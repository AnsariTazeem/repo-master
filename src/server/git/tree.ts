import { commitPattern, decode, runGit } from './run-git.ts';

/** Most entries returned for one directory level. */
export const maxTreeEntries = 500;

const maxListingBytes = 64 * 1024 * 1024;

export interface TreeEntry {
  name: string;
  path: string;
  kind: 'directory' | 'file' | 'symlink' | 'submodule';
  /** Files below a directory; 1 for a file, symlink or submodule. */
  fileCount: number;
  /** Total bytes of the files below a directory, or the size of the file. */
  size: number;
}

export interface TreeLevel {
  revision: string;
  path: string;
  /** Directories first, then other entries, each ordered by name; at most `maxTreeEntries`. */
  entries: TreeEntry[];
  /** Entries in the directory, including those left out of `entries`. */
  total: number;
  omitted: number;
}

export type TreeResult =
  | { state: 'ok'; tree: TreeLevel }
  | { state: 'invalid' | 'not-found'; error: string };

const byName = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

/** Reads one directory level of a pinned commit from its Git trees, with file counts and sizes per subtree. */
export async function readTreeLevel(repository: string, revision: string, path: string): Promise<TreeResult> {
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

  let listing: string;
  try {
    listing = decode(await runGit(repository, ['ls-tree', '-r', '-l', '-z', object], { maxBuffer: maxListingBytes, timeout: 30_000 }));
  } catch {
    return { state: 'not-found', error: 'The directory could not be read from the local Git data' };
  }

  const entries = new Map<string, TreeEntry>();
  for (const record of listing.split('\0')) {
    if (!record) continue;
    const tab = record.indexOf('\t');
    const [mode, type, , sizeText] = record.slice(0, tab).split(/ +/);
    const relative = record.slice(tab + 1);
    const slash = relative.indexOf('/');
    const name = slash < 0 ? relative : relative.slice(0, slash);
    const size = Number(sizeText) || 0;
    const existing = entries.get(name);
    if (slash >= 0) {
      if (existing) {
        existing.fileCount += 1;
        existing.size += size;
      } else {
        entries.set(name, { name, path: path ? `${path}/${name}` : name, kind: 'directory', fileCount: 1, size });
      }
      continue;
    }
    const kind = type === 'commit' ? 'submodule' : mode === '120000' ? 'symlink' : 'file';
    entries.set(name, { name, path: path ? `${path}/${name}` : name, kind, fileCount: 1, size });
  }

  const sorted = [...entries.values()].sort(
    (a, b) => Number(b.kind === 'directory') - Number(a.kind === 'directory') || byName(a.name, b.name),
  );
  return {
    state: 'ok',
    tree: {
      revision,
      path,
      entries: sorted.slice(0, maxTreeEntries),
      total: sorted.length,
      omitted: Math.max(0, sorted.length - maxTreeEntries),
    },
  };
}
