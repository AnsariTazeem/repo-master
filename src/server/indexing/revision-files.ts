import { commitPattern, missingBlobIds, readGitBlobBatch, requireBlobIds, requireCommit, runGit, streamTreePaths, treeBlobs, type RevisionBlob } from '../git/index.ts';
import { isSourcePath, sourceExtensions } from './source-paths.ts';

export { decodeRevisionBlobBatch, maxBlobBytes } from '../git/index.ts';
export type { RevisionBlob } from '../git/index.ts';

export { isSourcePath, sourceExtensions };

/** Most files and longest time spent listing one revision's tree. */
const listingLimits = { limit: 2_000_000, timeoutMs: 120_000 };

/** Lists the entire revision tree, or fails rather than returning a prefix as a complete inventory.
 * An internal caller may use a smaller budget; the normal ceiling is unchanged.
 */
export async function listRevisionFiles(repository: string, commit: string, limits = listingLimits): Promise<string[]> {
  if (!commitPattern.test(commit)) throw new Error('Revision must be a full lowercase Git commit ID');
  if (!Number.isSafeInteger(limits.limit) || limits.limit < 1 || !Number.isSafeInteger(limits.timeoutMs) || limits.timeoutMs < 1)
    throw new Error('Invalid revision file listing budget.');
  await requireCommit(repository, commit);
  const listing = await streamTreePaths(repository, commit, {
    limit: Math.min(listingLimits.limit, limits.limit), timeoutMs: Math.min(listingLimits.timeoutMs, limits.timeoutMs),
  });
  if (listing.stoppedBy === 'files') throw new Error('The revision file inventory exceeded its file limit.');
  if (listing.stoppedBy === 'time') throw new Error('The revision file inventory exceeded its time limit.');
  return listing.paths;
}

/**
 * Reads blobs for paths at a commit with one `git cat-file --batch` process. Never touches a working tree.
 * Files whose contents are not stored locally are reported as `missing` without being read.
 */
export async function readRevisionBlobs(repository: string, commit: string, paths: string[]): Promise<RevisionBlob[]> {
  if (!commitPattern.test(commit)) throw new Error('Revision must be a full lowercase Git commit ID');
  if (paths.length === 0) return [];
  const ids = await treeBlobs(repository, commit, paths);
  const matched = paths.filter((path) => ids.has(path)).map((path) => ({ path, id: ids.get(path)! }));
  requireBlobIds(matched);
  const absent = await missingBlobIds(repository, commit);
  const readable = matched.filter(({ id }) => !absent.has(id));
  // The tree lookup already proves exactly which object belongs to each path.
  // Submit only those object IDs to Git's line-delimited batch protocol.
  const read = new Map((await readGitBlobBatch(repository, readable)).map((blob) => [blob.path, blob]));
  return paths.map((path) => read.get(path) ?? { path, skipped: 'missing' });
}

/** The size of each named blob that is stored locally; blobs that are absent are left out. */
export async function blobSizes(repository: string, ids: readonly string[]): Promise<Map<string, number>> {
  const sizes = new Map<string, number>();
  const unique = [...new Set(ids)];
  for (let start = 0; start < unique.length; start += 5_000) {
    const batch = unique.slice(start, start + 5_000);
    const output = await runGit(repository, ['cat-file', '--batch-check=%(objectname) %(objectsize)'], { input: batch.map((id) => `${id}\n`).join(''), maxBuffer: 64 * 1024 * 1024 });
    for (const line of output.toString('utf8').split('\n')) {
      const [id, size] = line.split(' ');
      if (id && size !== undefined && /^\d+$/.test(size)) sizes.set(id, Number(size));
    }
  }
  return sizes;
}

/** Reads blobs by object ID in one batch, so the same contents are read once however many revisions hold them. */
export async function readBlobsById(repository: string, files: ReadonlyArray<{ path: string; id: string }>): Promise<RevisionBlob[]> {
  return readGitBlobBatch(repository, files);
}

