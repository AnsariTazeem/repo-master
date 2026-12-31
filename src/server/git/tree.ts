import { commitPattern, decode, runGit } from './run-git.ts';
import { countTreeLeaves, readTreeLevelListing } from './tree-leaf-count.ts';
import { assertRequiredRepositoryFence } from '../access/index.ts';

/** Most entries returned for one directory level. */
export const maxTreeEntries = 500;

const maxListingBytes = 64 * 1024 * 1024;

export interface TreeEntry {
  name: string;
  path: string;
  kind: 'directory' | 'file' | 'symlink' | 'submodule';
  /** Files below a directory; 1 for a file, symlink or submodule. */
  fileCount: number;
}

export interface TreeLevel {
  revision: string;
  path: string;
  /** Directories first, then other entries, each ordered by name; at most `maxTreeEntries`. */
  entries: TreeEntry[];
  /** Entries in the directory, including those left out of `entries`. */
  total: number;
  /** Entries after this page that were not returned. */
  omitted: number;
  /** Position of the first entry returned; present when it is not the start. */
  offset?: number;
  /** Where the next page starts; present when entries remain. */
  nextOffset?: number;
}

export type TreeResult =
  | { state: 'ok'; tree: TreeLevel }
  | { state: 'invalid' | 'not-found' | 'unavailable'; error: string };

const byName = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

/** Reads one directory level of a pinned commit from its Git trees, with a file count per subtree. */
export async function readTreeLevel(
  repository: string,
  revision: string,
  path: string,
  { offset = 0, limit = maxTreeEntries }: { offset?: number; limit?: number } = {},
): Promise<TreeResult> {
  if (!Number.isInteger(offset) || offset < 0 || !Number.isInteger(limit) || limit < 1 || limit > maxTreeEntries) {
    return { state: 'invalid', error: `Offset must be a whole number and limit a whole number from 1 to ${maxTreeEntries}` };
  }
  if (!commitPattern.test(revision)) {
    return { state: 'invalid', error: 'The revision must be a full lowercase commit ID' };
  }
  let revisionType: string;
  try {
    revisionType = (await runGit(repository, ['cat-file', '-t', revision])).toString('utf8').trim();
  } catch {
    return { state: 'not-found', error: 'The revision does not exist in this repository' };
  }
  if (revisionType !== 'commit') return { state: 'invalid', error: 'The revision must be a commit' };

  const object = path ? `${revision}:${path}` : `${revision}^{tree}`;
  let type: string;
  try {
    type = (await runGit(repository, ['cat-file', '-t', object])).toString('utf8').trim();
  } catch {
    return { state: 'not-found', error: 'The path does not exist at this revision' };
  }
  if (type !== 'tree') return { state: 'invalid', error: 'The path is not a directory' };

  // The commit and directory have already been proven to exist. A failed
  // bounded listing is unavailable, not evidence of a missing directory.
  const unavailable = { state: 'unavailable' as const, error: 'The directory could not be read completely from the local Git data. Try again.' };
  let output: Buffer;
  try {
    output = await readTreeLevelListing(repository, object, maxListingBytes, 30_000);
  } catch { return unavailable; }
  let listing: string;
  try { listing = decode(output); } catch {
    // Preserve the existing UTF-8-only DTO behavior for unrepresentable raw names.
    return { state: 'not-found', error: 'The directory could not be read from the local Git data' };
  }

  const entries: TreeEntry[] = [];
  const treeIds = new Map<string, string>();
  const names = new Set<string>();
  if (listing && !listing.endsWith('\0')) return unavailable;
  for (const record of listing ? listing.slice(0,-1).split('\0') : []) {
    const tab = record.indexOf('\t');
    if (tab < 1) return unavailable;
    const metadata = /^([0-7]{6}) (tree|blob|commit) ([a-f0-9]{40}|[a-f0-9]{64})$/.exec(record.slice(0,tab));
    if (!metadata || metadata[3].length !== revision.length) return unavailable;
    const [,mode,type,id] = metadata;
    if ((type === 'tree' && mode !== '040000') || (type === 'commit' && mode !== '160000') ||
      (type === 'blob' && mode !== '120000' && !/^100[0-7]{3}$/.test(mode))) return unavailable;
    const name = record.slice(tab + 1);
    if (!name || name === '.' || name === '..' || name.includes('/') || names.has(name)) return unavailable;
    names.add(name);
    const entryPath = path ? `${path}/${name}` : name;
    if (type === 'tree') {
      treeIds.set(entryPath, id);
      entries.push({ name, path: entryPath, kind: 'directory', fileCount: 0 });
    } else {
      const kind = type === 'commit' ? 'submodule' : mode === '120000' ? 'symlink' : 'file';
      entries.push({ name, path: entryPath, kind, fileCount: 1 });
    }
  }

  const sorted = entries.sort(
    (a, b) => Number(b.kind === 'directory') - Number(a.kind === 'directory') || byName(a.name, b.name),
  );
  const shown = sorted.slice(offset, offset + limit);
  try {
    const directories = shown.filter((entry) => entry.kind === 'directory');
    // Coalesce identical subtrees only in this one request/fence. Cache only
    // complete validated counts, never a failed or timed-out prefix.
    const counts = new Map<string,Promise<number>>();
    for (let start = 0; start < directories.length; start += countConcurrency) {
      const settled=await Promise.allSettled(
        directories.slice(start, start + countConcurrency).map(async (entry) => {
          const id=treeIds.get(entry.path)!;
          let pending=counts.get(id);
          if(!pending){pending=countFiles(repository,id);counts.set(id,pending);}
          entry.fileCount = await pending;
        }),
      );
      // Wait for sibling walks even when one fails.
      if(settled.some(result=>result.status==='rejected'))throw new Error('Tree count unavailable.');
    }
  } catch { return unavailable; }
  return {
    state: 'ok',
    tree: {
      revision,
      path,
      entries: shown,
      total: sorted.length,
      omitted: Math.max(0, sorted.length - offset - shown.length),
      ...(offset ? { offset } : {}),
      ...(sorted.length > offset + shown.length ? { nextOffset: offset + shown.length } : {}),
    },
  };
}

const countConcurrency = 8;
const maxCachedCounts = 20_000;
const countCache = new Map<string, number>();

/** Files below one tree, from names only so blobs that were never downloaded are not needed. Cached by tree ID. */
async function countFiles(repository: string, treeId: string): Promise<number> {
  assertRequiredRepositoryFence();
  const key = `${repository}\0${treeId}`;
  const known = countCache.get(key);
  if (known !== undefined) return known;
  const count = await countTreeLeaves(repository, treeId);
  assertRequiredRepositoryFence();
  if (countCache.size >= maxCachedCounts) countCache.delete(countCache.keys().next().value!);
  countCache.set(key, count);
  return count;
}
