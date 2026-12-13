import { spawn } from 'node:child_process';
import { inheritedEnvironment } from '../config/index.ts';
import { commitPattern, missingBlobIds, requireCommit, runGit, streamTreePaths, treeBlobs } from '../git/index.ts';
import { adapterConfigured } from './languages/index.ts';
import { isReferenceTarget } from './file-kinds.ts';

export const defaultFileBudget = 600;
export const maxBlobBytes = 1024 * 1024;
const maxAncestorLevels = 2;

export const sourceExtensions = ['.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs'] as const;
/** Paths whose symbols the indexer reads: TypeScript and JavaScript, and the languages with an adapter. */
export const isSourcePath = (path: string) => sourceExtensions.some((extension) => path.endsWith(extension)) || adapterConfigured(path) !== undefined;

/** Most files and longest time spent listing one revision's tree. */
const listingLimits = { limit: 2_000_000, timeoutMs: 120_000 };

/** Lists the blob paths of a commit straight from Git objects, streamed so a very large tree is never buffered whole. */
export async function listRevisionFiles(repository: string, commit: string): Promise<string[]> {
  if (!commitPattern.test(commit)) throw new Error('Revision must be a full lowercase Git commit ID');
  await requireCommit(repository, commit);
  return (await streamTreePaths(repository, commit, listingLimits)).paths;
}

export interface RevisionBlob {
  path: string;
  /** Present when the blob was read and is valid UTF-8 text within the size limit. */
  text?: string;
  /** Why the blob could not be read as text. `fetch-limit` means its contents were not fetched within the merge limits. */
  skipped?: 'missing' | 'too-large' | 'binary' | 'fetch-limit';
}

/**
 * Reads blobs for paths at a commit with one `git cat-file --batch` process. Never touches a working tree.
 * Files whose contents are not stored locally are reported as `missing` without being read.
 */
export async function readRevisionBlobs(repository: string, commit: string, paths: string[]): Promise<RevisionBlob[]> {
  if (!commitPattern.test(commit)) throw new Error('Revision must be a full lowercase Git commit ID');
  if (paths.length === 0) return [];
  const ids = await treeBlobs(repository, commit, paths);
  const absent = await missingBlobIds(repository, commit);
  const readable = paths.filter((path) => ids.has(path) && !absent.has(ids.get(path)!));
  const read = new Map((await readBlobBatch(repository, commit, readable)).map((blob) => [blob.path, blob]));
  return paths.map((path) => read.get(path) ?? { path, skipped: 'missing' });
}

async function readBlobBatch(repository: string, commit: string, paths: string[]): Promise<RevisionBlob[]> {
  if (paths.length === 0) return [];
  const child = spawn('git', ['--literal-pathspecs', '-C', repository, 'cat-file', '--batch'], {
    env: { ...inheritedEnvironment(), GIT_NO_REPLACE_OBJECTS: '1', GIT_NO_LAZY_FETCH: '1', GIT_CONFIG_COUNT: '0' },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  const chunks: Buffer[] = [];
  let failure = '';
  child.stdout.on('data', (chunk: Buffer) => chunks.push(chunk));
  child.stderr.on('data', (chunk: Buffer) => (failure += chunk.toString('utf8')));
  const closed = new Promise<number | null>((done, fail) => {
    child.on('error', fail);
    child.on('close', done);
  });
  child.stdin.on('error', () => {});
  child.stdin.end(paths.map((path) => `${commit}:${path}\n`).join(''));
  const code = await closed;
  if (code !== 0) throw new Error(`Git could not read revision files: ${failure.trim() || `exit ${code}`}`);

  const output = Buffer.concat(chunks);
  const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
  const blobs: RevisionBlob[] = [];
  let offset = 0;
  for (const path of paths) {
    const end = output.indexOf(0x0a, offset);
    if (end < 0) throw new Error('Git returned an incomplete blob stream');
    const header = output.toString('utf8', offset, end).split(' ');
    offset = end + 1;
    if (header[1] === 'missing') {
      blobs.push({ path, skipped: 'missing' });
      continue;
    }
    const size = Number(header[2]);
    const body = output.subarray(offset, offset + size);
    offset += size + 1;
    if (header[1] !== 'blob') blobs.push({ path, skipped: 'missing' });
    else if (size > maxBlobBytes) blobs.push({ path, skipped: 'too-large' });
    else {
      try {
        blobs.push({ path, text: decoder.decode(body) });
      } catch {
        blobs.push({ path, skipped: 'binary' });
      }
    }
  }
  return blobs;
}

export interface IndexScope {
  /** Directories that contain the changed source files. */
  directories: string[];
  /** Files selected for indexing, in priority order. */
  files: string[];
  /** Files that matched the neighbourhood but did not fit in the budget. */
  omitted: number;
  fileBudget: number;
  /** Files left out by the budget, per package, largest first; only present for workspace repositories. */
  omittedByPackage?: Array<{ package: string; files: number }>;
}

/** What the scope needs to know about a monorepo's packages. */
export interface ScopePackages {
  /** Directory of the package containing a path. */
  packageOf(path: string): string | undefined;
  /** Directories of the packages that depend on the given ones. */
  dependents(packages: readonly string[]): string[];
}

const parentOf = (path: string) => (path.includes('/') ? path.slice(0, path.lastIndexOf('/')) : '');

/**
 * Picks the files to index: changed files, their directory siblings, then the files of nearby
 * ancestor directories and their immediate subdirectories, stopping at the budget. With package information the
 * remaining source files of the changed packages come after that, then those of the packages that depend on them.
 */
export function selectScope(allPaths: string[], changedPaths: string[], fileBudget = defaultFileBudget, packages?: ScopePackages): IndexScope {
  if (!Number.isInteger(fileBudget) || fileBudget < 1) throw new Error('File budget must be a positive integer');
  const present = new Set(allPaths);
  const byDirectory = new Map<string, string[]>();
  for (const path of [...allPaths].sort()) {
    const directory = parentOf(path);
    byDirectory.set(directory, [...(byDirectory.get(directory) ?? []), path]);
  }

  const changed = [...new Set(changedPaths)].filter((path) => present.has(path) && (isSourcePath(path) || isReferenceTarget(path))).sort();
  const directories = [...new Set(changed.map(parentOf))].sort();
  const ordered: string[] = [...changed];
  const addDirectory = (directory: string) => ordered.push(...(byDirectory.get(directory) ?? []));

  directories.forEach(addDirectory);
  const visited = new Set(directories);
  let ancestors = directories;
  for (let level = 0; level < maxAncestorLevels && ancestors.length > 0; level += 1) {
    ancestors = [...new Set(ancestors.filter((directory) => directory !== '').map(parentOf))].sort();
    for (const ancestor of ancestors) {
      const children = [...byDirectory.keys()].filter((directory) => parentOf(directory) === ancestor && directory !== '');
      for (const directory of [ancestor, ...children.sort()]) {
        if (visited.has(directory)) continue;
        visited.add(directory);
        addDirectory(directory);
      }
    }
  }

  if (packages) {
    const sources = [...allPaths].filter(isSourcePath).sort((a, b) => a.split('/').length - b.split('/').length || (a < b ? -1 : 1));
    const touched = [...new Set(changed.map((path) => packages.packageOf(path)).filter((path): path is string => path !== undefined))].sort();
    const addPackages = (selected: readonly string[]) => {
      const wanted = new Set(selected);
      for (const path of sources) {
        const owner = packages.packageOf(path);
        if (owner !== undefined && wanted.has(owner)) ordered.push(path);
      }
    };
    addPackages(touched);
    addPackages(packages.dependents(touched));
  }
  const unique = [...new Set(ordered)];
  const left = new Map<string, number>();
  if (packages) {
    for (const path of unique.slice(fileBudget)) {
      const owner = packages.packageOf(path) ?? '';
      left.set(owner, (left.get(owner) ?? 0) + 1);
    }
  }
  return {
    directories,
    files: unique.slice(0, fileBudget),
    omitted: Math.max(0, unique.length - fileBudget),
    fileBudget,
    ...(packages ? { omittedByPackage: [...left.entries()].map(([name, files]) => ({ package: name, files })).sort((a, b) => b.files - a.files || (a.package < b.package ? -1 : 1)) } : {}),
  };
}
