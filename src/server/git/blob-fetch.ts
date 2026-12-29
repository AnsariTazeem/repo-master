import { StorageCapacityError } from '../capacity/index.ts';
// Fetches the contents of named files at pinned commits, one blob ID at a time, within byte and file limits.
// Repositories hold pinned commits without file contents, and every other Git call has lazy fetching disabled,
// so this is the only place file contents are transferred. Nothing from the repository is ever executed.
import { defaultFetchLimits, loadConfig } from '../config/index.ts';
import { isLocalGitPath, isRegisteredLocalCheckout, publicGitOrigin, verifyPublicGitCheckout } from './public-fetch-policy.ts';
import { commitPattern, GitPackLimitError, runGit } from './run-git.ts';
import { requireOutsideResidentGitEvaluation } from './resident-evaluation.ts';

export interface FetchLimits {
  /** Largest total size, in bytes, of the wanted files kept locally for one request. */
  maxBytes: number;
  /** Largest number of wanted files kept locally for one request. */
  maxFiles: number;
}

export { defaultFetchLimits };

const largestBatch = 200;
const pathsPerListing = 500;
const fetchTimeout = 180_000;

/** Limits from the configuration, read when called so a changed environment applies. */
export const fetchLimits = (): FetchLimits => loadConfig().fetch;

export interface WantedBlob {
  commit: string;
  path: string;
}

export interface SkippedBlob extends WantedBlob {
  /** `limit` when the byte or file limit was reached first; `unavailable` when the remote did not provide it. */
  reason: 'limit' | 'unavailable';
}

export interface BlobFetchReport {
  limits: FetchLimits;
  /** Wanted files that exist as files at their commit. */
  requested: number;
  /** Wanted files present locally after the fetch. */
  files: number;
  /** Total size of those files. */
  bytes: number;
  /** Files transferred by this call. */
  fetched: number;
  skipped: SkippedBlob[];
}

/** Blob IDs of the named paths at a commit. Paths that are missing or are not files are left out. */
export async function treeBlobs(repository: string, commit: string, paths: string[], signal?: AbortSignal): Promise<Map<string, string>> {
  const blobs = new Map<string, string>();
  const unique = [...new Set(paths)];
  for (let index = 0; index < unique.length; index += pathsPerListing) {
    const output = await runGit(repository, ['ls-tree', '-z', '--full-tree', commit, '--', ...unique.slice(index, index + pathsPerListing)], {
      maxBuffer: 64 * 1024 * 1024,
      signal,
    });
    for (const entry of output.toString('utf8').split('\0')) {
      const tab = entry.indexOf('\t');
      if (tab < 0) continue;
      const [, type, id] = entry.slice(0, tab).split(' ');
      if (type === 'blob') blobs.set(entry.slice(tab + 1), id);
    }
  }
  return blobs;
}

/** Blob IDs referenced by the tree of a commit whose contents are not stored locally. */
export async function missingBlobIds(repository: string, commit: string, signal?: AbortSignal): Promise<Set<string>> {
  const output = await runGit(repository, ['rev-list', '--objects', '--missing=print', `${commit}^{tree}`], {
    maxBuffer: 512 * 1024 * 1024,
    timeout: 60_000,
    signal,
  });
  const missing = new Set<string>();
  for (const line of output.toString('utf8').split('\n')) if (line.startsWith('?')) missing.add(line.slice(1).trim());
  return missing;
}

/** Sizes of blobs that are stored locally. */
async function blobSizes(repository: string, ids: string[], signal?: AbortSignal): Promise<Map<string, number>> {
  const sizes = new Map<string, number>();
  if (!ids.length) return sizes;
  const output = await runGit(repository, ['cat-file', '--batch-check=%(objectname) %(objectsize)'], {
    input: ids.map((id) => `${id}\n`).join(''),
    maxBuffer: 64 * 1024 * 1024,
    signal,
  });
  for (const line of output.toString('utf8').split('\n')) {
    const [id, size] = line.split(' ');
    if (id && /^\d+$/.test(size ?? '')) sizes.set(id, Number(size));
  }
  return sizes;
}

async function originUrl(repository: string, signal?: AbortSignal): Promise<string | undefined> {
  try {
    if (!isRegisteredLocalCheckout(repository)) {
      const canonical = publicGitOrigin(repository);
      await verifyPublicGitCheckout(repository, canonical);
      return canonical;
    }
    const local = (await runGit(repository, ['config', '--get', 'remote.origin.url'], { signal })).toString('utf8').trim();
    return isLocalGitPath(local) ? local : undefined;
  } catch {
    signal?.throwIfAborted();
    return undefined;
  }
}

/** Fetches exactly the given blob IDs. No history is negotiated, so nothing but these objects is sent. */
async function fetchIds(repository: string, remote: string, ids: string[], signal?: AbortSignal) {
  const local = isRegisteredLocalCheckout(repository) && isLocalGitPath(remote);
  if (!local) await verifyPublicGitCheckout(repository, remote);
  await runGit(
    repository,
    [
      '-c', 'fetch.negotiationAlgorithm=noop',
      'fetch', '--quiet', '--no-tags', '--no-write-fetch-head', '--no-recurse-submodules', '--no-auto-gc',
      'origin', ...ids,
    ],
    { ...(local ? { network: { remote } } : { publicNetwork: true }), timeout: fetchTimeout, signal },
  );
}

/**
 * Makes the wanted files readable locally, in the given priority order. Files already present count toward the
 * limits first; missing ones are fetched by blob ID in growing batches while the limits allow. The limits are checked
 * before each batch, and a batch is sized from the largest file seen so far. A batch the remote rejects is split until
 * the failing files are found. Everything not made available is listed in `skipped`.
 */
export async function fetchBlobs(repository: string, wanted: WantedBlob[], limits: FetchLimits = fetchLimits(), signal?: AbortSignal): Promise<BlobFetchReport> {
  const byCommit = new Map<string, string[]>();
  for (const { commit, path } of wanted) {
    if (!commitPattern.test(commit)) throw new Error('Revision must be a full lowercase Git commit ID');
    byCommit.set(commit, [...(byCommit.get(commit) ?? []), path]);
  }

  const missing = new Set<string>();
  const trees = new Map<string, Map<string, string>>();
  for (const [commit, paths] of byCommit) {
    const blobs = await treeBlobs(repository, commit, paths, signal);
    trees.set(commit, blobs);
    if (blobs.size) for (const id of await missingBlobIds(repository, commit, signal)) missing.add(id);
  }

  // One entry per blob ID, in the order it is first wanted.
  const owners = new Map<string, WantedBlob[]>();
  let requested = 0;
  for (const item of wanted) {
    const id = trees.get(item.commit)!.get(item.path);
    if (!id) continue;
    const known = owners.get(id);
    if (known?.some((owner) => owner.commit === item.commit && owner.path === item.path)) continue;
    requested += 1;
    owners.set(id, [...(known ?? []), item]);
  }

  const ids = [...owners.keys()];
  const sizes = await blobSizes(repository, ids.filter((id) => !missing.has(id)), signal);
  let bytes = [...sizes.values()].reduce((total, size) => total + size, 0);
  let files = sizes.size;
  let largest = Math.max(1, ...sizes.values());
  let fetched = 0;
  const queue = ids.filter((id) => missing.has(id));
  const unavailable = new Set<string>();
  const packLimited = new Set<string>();
  let packCapReached = false;
  if (queue.length) requireOutsideResidentGitEvaluation();
  const remote = queue.length ? await originUrl(repository, signal) : undefined;

  let failuresWithoutProgress = 0;
  const attempt = async (batch: string[]): Promise<void> => {
    if (packCapReached) { batch.forEach(id => packLimited.add(id)); return; }
    if (failuresWithoutProgress >= 3) {
      batch.forEach((id) => unavailable.add(id));
      return;
    }
    try {
      await fetchIds(repository, remote!, batch, signal);
    } catch (error) {
      signal?.throwIfAborted();
      // Reserve denial is backpressure, not a remote error to split/retry.
      if (error instanceof StorageCapacityError) throw error;
      if (error instanceof GitPackLimitError) {
        batch.forEach(id => packLimited.add(id));
        packCapReached = true;
        return;
      }
      if (batch.length === 1) {
        unavailable.add(batch[0]);
        failuresWithoutProgress += 1;
        return;
      }
      const middle = Math.ceil(batch.length / 2);
      await attempt(batch.slice(0, middle));
      await attempt(batch.slice(middle));
      return;
    }
    failuresWithoutProgress = 0;
    const received = await blobSizes(repository, batch, signal);
    for (const [id, size] of received) {
      bytes += size;
      files += 1;
      fetched += owners.get(id)!.length;
      largest = Math.max(largest, size);
    }
    for (const id of batch) if (!received.has(id)) unavailable.add(id);
  };

  // The first batch holds one file when no size is known yet; batches then double.
  let size = sizes.size ? largestBatch : 1;
  while (remote && !packCapReached && queue.length && bytes < limits.maxBytes && files < limits.maxFiles) {
    const fits = Math.floor((limits.maxBytes - bytes) / largest);
    if (fits < 1) break;
    const count = Math.min(size, largestBatch, limits.maxFiles - files, fits);
    await attempt(queue.splice(0, count));
    size *= 2;
  }

  const left = new Set(queue);
  const skipped: SkippedBlob[] = [];
  for (const id of ids) {
    if (!missing.has(id)) continue;
    const reason: SkippedBlob['reason'] | undefined = packLimited.has(id) || left.has(id) && !!remote ? 'limit' : unavailable.has(id) || !remote ? 'unavailable' : undefined;
    if (reason) skipped.push(...owners.get(id)!.map((owner) => ({ ...owner, reason })));
  }
  return { limits, requested, files, bytes, fetched, skipped };
}
