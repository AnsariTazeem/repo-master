// Finds the files that may import a set of changed files, without reading the whole repository: one `git grep` over
// the pinned revision for the specifiers other files would use to name them. Candidates are checked later by parsing.
import { posix } from 'node:path';
import { hasPortableGitLocale } from '../config/index.ts';
import { isRegisteredLocalCheckout, spawnScopedGitRead } from '../git/index.ts';
import { assertRequiredRepositoryFence, currentRepositoryFence } from '../access/index.ts';
import { fixedLiteralChunkSize, pruneLiteralPatterns } from './literal-dominance.ts';
import { type FetchLimits, fetchBlobs, missingBlobIds, runGit } from '../git/index.ts';
import { classifyPath, fileKind, isIndexInput } from './file-kinds.ts';
import { adapterConfigured } from './languages/index.ts';
import { sourceExtensions } from './source-paths.ts';
import { blobSizes } from './revision-files.ts';
import type { WorkspaceLocator } from './build-graph.ts';

/** One search: files with these extensions that contain any of the fixed strings, as whole words when `words` is set. */
export interface SearchGroup {
  patterns: string[];
  extensions: string[];
  words?: boolean;
}

export interface SearchSeed {
  path: string;
  /** Namespace of a Java or Go file, read from its parse, when known. */
  unit?: string;
}

const scriptExtensions = [...sourceExtensions, '.vue', '.svelte', '.html', '.htm'];
const referenceExtensions = [...scriptExtensions, '.css', '.scss', '.sass', '.less'];
const quotes = ["'", '"', '`'];

const stemOf = (path: string) => {
  const base = posix.basename(path);
  return base.replace(/\.d\.[cm]?ts$/, '').replace(/\.[^.]*$/, '') || base;
};

/** The names other files use for a module: its file name, and its directory for an index or package entry file. */
function moduleNames(path: string): string[] {
  const stem = stemOf(path);
  const directory = posix.basename(posix.dirname(path));
  const names = ['__init__', 'mod'].includes(stem) ? [] : [stem];
  if (['index', '__init__', 'mod', 'lib', 'main'].includes(stem) && directory && directory !== '.') names.push(directory);
  return names;
}

/** The searches that find files which may name any of the seeds. */
export function searchGroups(seeds: readonly SearchSeed[], workspace?: Pick<WorkspaceLocator, 'specifiersFor'>): SearchGroup[] {
  const script = new Set<string>();
  const python = new Set<string>();
  const go = new Set<string>();
  const javaWords = new Set<string>();
  const javaImports = new Set<string>();
  const rust = new Set<string>();
  const reference = new Set<string>();
  /** A module path as written in an import: ending a quoted string, or followed by an extension. */
  const ending = (into: Set<string>, name: string, bare = false) => {
    for (const q of quotes) {
      into.add(`/${name}${q}`);
      // A script names a module by a path with a slash or by a package name; stylesheets may name a sibling bare.
      if (bare) into.add(`${q}${name}${q}`);
    }
    into.add(`/${name}.`);
    into.add(`${q0}${name}.`);
  };
  const q0 = "'";
  for (const { path, unit } of seeds) {
    const adapter = adapterConfigured(path);
    if (adapter?.id === 'python') for (const name of moduleNames(path)) python.add(name);
    else if (adapter?.id === 'go') {
      const directory = posix.basename(posix.dirname(path));
      if (directory && directory !== '.') {
        go.add(`/${directory}"`);
        go.add(`"${directory}"`);
      }
    } else if (adapter?.id === 'java') {
      javaWords.add(stemOf(path));
      if (unit) javaImports.add(`${unit}.*`);
    } else if (adapter?.id === 'rust') for (const name of moduleNames(path)) rust.add(name);
    else if (sourceExtensions.some((extension) => path.endsWith(extension))) {
      for (const name of moduleNames(path)) ending(script, name);
      if (['index', 'main'].includes(stemOf(path))) for (const q of quotes) for (const name of ['.', '..', '/.', '/..']) script.add(name.startsWith('/') ? `${name}${q}` : `${q}${name}${q}`);
      for (const specifier of workspace?.specifiersFor?.(path) ?? []) {
        for (const q of quotes) {
          script.add(`${q}${specifier}${q}`);
          script.add(`${q}${specifier}/`);
        }
        script.add(`${q0}${specifier}.`);
      }
    } else {
      reference.add(posix.basename(path));
      if (fileKind(path) === 'style') {
        const stem = stemOf(path).replace(/^_/, '');
        ending(reference, stem, true);
        ending(reference, `_${stem}`, true);
      }
    }
  }
  const groups: SearchGroup[] = [
    { patterns: [...script], extensions: scriptExtensions },
    { patterns: [...python], extensions: ['.py'], words: true },
    { patterns: [...go], extensions: ['.go'] },
    { patterns: [...javaWords], extensions: ['.java'], words: true },
    { patterns: [...javaImports], extensions: ['.java'] },
    { patterns: [...rust], extensions: ['.rs'], words: true },
    { patterns: [...reference], extensions: referenceExtensions },
  ];
  return groups.filter((group) => group.patterns.length > 0);
}

/** Files that can use a changed file's names without importing it: the others in its Go package or Java package directory. */
export function siblingCandidates(seeds: readonly SearchSeed[], revisionPaths: readonly string[]): string[] {
  const directories = new Map<string, Set<string>>();
  for (const { path } of seeds) {
    const adapter = adapterConfigured(path);
    if (adapter?.id !== 'go' && adapter?.id !== 'java') continue;
    const directory = posix.dirname(path);
    (directories.get(directory) ?? directories.set(directory, new Set()).get(directory)!).add(adapter.id);
  }
  if (!directories.size) return [];
  return revisionPaths.filter((path) => {
    const adapter = adapterConfigured(path);
    return adapter !== undefined && directories.get(posix.dirname(path))?.has(adapter.id);
  });
}

const nativeOutputBytes = 64 * 1024 * 1024;
// Speculative work is smaller than the original per-command output bound.
// No candidate group is accumulated without independently bounding its raw
// records and actual bytes; the ordinary native path retains its old limit.
const compactOutputBytes = 8 * 1024 * 1024;
const compactOutputRecords = 32_768;

/** True for paths that are build output or vendored code, which never count as importers. */
export const isGeneratedPath = (path: string) => classifyPath(path) === 'generated';

export interface SearchOutcome {
  /** Unordered membership of paths whose contents matched. */
  paths: Set<string>;
  /** Source files whose contents are not stored locally and so could not be searched. */
  notDownloaded: number;
  oversized: number;
}

/**
 * Searches the files of one commit. Uses `git grep`; when the repository lacks some file contents, searches the
 * contents it has and counts the files it could not read.
 */
export async function searchRevision(repository: string, commit: string, groups: readonly SearchGroup[],
  allowLiteralCompaction = true): Promise<SearchOutcome> {
  const paths = new Set<string>();
  let incomplete = false;
  for (const group of groups) {
    // Only the verified Linux native command path has the measured argv,
    // locale and process bounds. All other callers keep their original work.
    const read: NativeGrepRead = (terms, bound) => gitGrep(repository, commit, terms, group.extensions, group.words, bound);
    // Existing source availability observations can conservatively decline
    // this speculation. Zero known missing objects is not a completeness
    // certificate; all original native diagnostic and replay checks remain.
    const compacted = allowLiteralCompaction && !group.words && group.patterns.length > fixedLiteralChunkSize &&
      supportsLiteralCompaction(repository) ? await tryCompactFixedGroup(group.patterns, paths, read) : undefined;
    const complete = compacted ?? await searchFixedGroup(group.patterns, undefined, paths, read);
    if (!complete) {
      incomplete = true;
      break;
    }
  }
  if (!incomplete) return { paths, notDownloaded: 0, oversized: 0 };
  return scanPresent(repository, commit, groups);
}

/** Production verified Git uses a scrubbed C locale. The explicit local
 * fixture capability inherits its environment; limit it to the independently
 * exercised C/C.UTF-8 locale family, leaving all other contexts unchanged.
 */
function supportsLiteralCompaction(repository: string): boolean {
  if (process.platform !== 'linux' || !currentRepositoryFence()) return false;
  if (!isRegisteredLocalCheckout(repository)) return true;
  return hasPortableGitLocale();
}

type NativeGrepBound = { bytes: number; records: number };
type NativeGrepResult = { paths: string[]; rawBytes: number };
type NativeGrepRead = (patterns: string[], bound?: NativeGrepBound) => Promise<NativeGrepResult | undefined>;

// One additional speculative result/plan arena per process. The ordinary
// native path never waits for this capacity or shares results with another job.
let compacting = false;
export async function tryCompactFixedGroup(original: string[], paths: Set<string>, read: NativeGrepRead): Promise<boolean | undefined> {
  if (compacting) return undefined;
  compacting = true;
  try {
    const candidate = await pruneLiteralPatterns(original);
    if (!candidate || Math.ceil(candidate.length / fixedLiteralChunkSize) >= Math.ceil(original.length / fixedLiteralChunkSize)) return undefined;
    return await searchFixedGroup(original, candidate, paths, read);
  } finally {
    compacting = false;
  }
}

/** Keep the old native groups as the authority for native-vs-sparse fallback.
 * A compacted OR can redistribute matches between chunks. Every original
 * chunk's path set is a subset of the compacted union. Summed raw stdout bytes
 * (including duplicate records) upper bound each original chunk's output.
 * If not certified, discard the speculative group and replay exact old chunks.
 * Exceptions, including access loss, cancellation and native timeout, propagate.
 */
export async function searchFixedGroup(original: string[], compacted: string[] | undefined,
  paths: Set<string>, read: NativeGrepRead): Promise<boolean> {
  if (compacted?.length) {
    const staged = new Set<string>();
    let rawBytes = 0, records = 0, certified = true;
    for (let index = 0; index < compacted.length; index += fixedLiteralChunkSize) {
      const result = await read(compacted.slice(index, index + fixedLiteralChunkSize), {
        bytes: compactOutputBytes - rawBytes, records: compactOutputRecords - records,
      });
      if (result === undefined) { certified = false; break; }
      rawBytes += result.rawBytes;
      records += result.paths.length;
      if (rawBytes > compactOutputBytes || records > compactOutputRecords) { certified = false; break; }
      for (const path of result.paths) staged.add(path);
    }
    if (certified) {
      assertRequiredRepositoryFence();
      for (const path of staged) paths.add(path);
      assertRequiredRepositoryFence();
      return true;
    }
  }
  for (let index = 0; index < original.length; index += fixedLiteralChunkSize) {
    const result = await read(original.slice(index, index + fixedLiteralChunkSize));
    if (result === undefined) return false;
    for (const path of result.paths) paths.add(path);
  }
  return true;
}

async function gitGrep(repository: string, commit: string, patterns: string[], extensions: string[], words = false,
  bound?: NativeGrepBound): Promise<NativeGrepResult | undefined> {
  const args = [
    'grep', '-l', '-z', '-I', '-F', '--no-color', ...(words ? ['-w'] : []),
    ...patterns.flatMap((pattern) => ['-e', pattern]),
    commit, '--', ...extensions.map((extension) => '*'+extension),
  ];
  // The extension pathspecs are intentional Git globs, not literal file paths.
  const {child,wait,stop}=await spawnScopedGitRead(repository,args,{literalPathspecs:false,timeoutMs:120_000});
  child.stdin.end();
  const chunks:Buffer[]=[];
  let bytes=0,overflow=false;
  child.stdout.on('data',(chunk:Buffer)=>{
    if(overflow)return;
    bytes+=chunk.length;
    if(bytes > (bound?.bytes ?? nativeOutputBytes)){overflow=true;stop();return;}
    chunks.push(chunk);
  });
  // Some Git versions emit an unreadable-blob diagnostic and still return
  // 0 or 1. A match/exit status alone cannot certify whole-revision search.
  // Drain diagnostics without retaining or exposing any repository data.
  let diagnostic = false;
  child.stderr.on('data', (chunk: Buffer) => { if (chunk.length) diagnostic = true; });
  let code:number|null;
  try{code=await wait;}catch(error){
    // The fallback may never turn a lost or changed grant into partial results.
    assertRequiredRepositoryFence();throw error;
  }
  assertRequiredRepositoryFence();
  if(overflow||diagnostic||(code!==0&&code!==1))return undefined;
  const output = Buffer.concat(chunks);
  const prefix=commit+':';
  if (bound) {
    // Certify raw record shape/count before splitting into JS strings. Do not
    // infer output byte size from decoded Unicode path lengths.
    if (!validCompactGrepOutput(output, prefix, code, bound.records)) return undefined;
    assertRequiredRepositoryFence();
  }
  const paths = output.toString('utf8').split('\0').filter(Boolean)
    .map(entry=>entry.startsWith(prefix)?entry.slice(prefix.length):entry);
  return { paths, rawBytes: bytes };
}

/** Only speculative results need this additional raw-output certificate.
 * Any inconsistency defers to the unchanged original native decoder/replay.
 */
export function validCompactGrepOutput(output: Buffer, prefix: string, code: number | null, maxRecords: number): boolean {
  if (code === 1) return output.length === 0;
  if (code !== 0 || !output.length) return false;
  const pinnedPrefix = Buffer.from(prefix);
  let records = 0, offset = 0;
  while (offset < output.length) {
    const end = output.indexOf(0, offset);
    if (end <= offset + pinnedPrefix.length || ++records > maxRecords ||
      !output.subarray(offset, offset + pinnedPrefix.length).equals(pinnedPrefix)) return false;
    offset = end + 1;
  }
  return true;
}

const scanChunk = 24;
const scanBytes = 1024 * 1024;

/** The search over the blobs that are stored locally, read in batches, for repositories that lack some contents. */
async function scanPresent(repository: string, commit: string, groups: readonly SearchGroup[]): Promise<SearchOutcome> {
  const extensions = new Set(groups.flatMap((group) => group.extensions));
  const listing = (await runGit(repository, ['ls-tree', '-r', '-z', '--full-tree', commit], { maxBuffer: 512 * 1024 * 1024, timeout: 120_000 })).toString('utf8');
  const missing = await missingBlobIds(repository, commit);
  const matchers = groups.map((group) => ({
    extensions: group.extensions,
    test: group.words
      ? (text: string) => group.patterns.some((pattern) => new RegExp(`(^|[^A-Za-z0-9_])${pattern.replace(/[\\.^$*+?()[\]{}|]/g, '\\$&')}([^A-Za-z0-9_]|$)`, 'm').test(text))
      : (text: string) => group.patterns.some((pattern) => text.includes(pattern)),
  }));
  const files: Array<{ path: string; id: string }> = [];
  let notDownloaded = 0;
  for (const entry of listing.split('\0')) {
    const tab = entry.indexOf('\t');
    if (tab < 0) continue;
    const [, type, id] = entry.slice(0, tab).split(' ');
    const path = entry.slice(tab + 1);
    if (type !== 'blob' || !extensions.has(posix.extname(path)) || isGeneratedPath(path)) continue;
    if (missing.has(id)) notDownloaded += 1;
    else files.push({ path, id });
  }
  const sizes = await blobSizes(repository, [...new Set(files.map((file) => file.id))]);
  let oversized = 0;
  const readable = files.filter(({ id }) => {
    const size = sizes.get(id);
    if (size === undefined) notDownloaded += 1;
    else if (size > scanBytes) oversized += 1;
    return size !== undefined && size <= scanBytes;
  });
  const found = new Set<string>();
  for (let start = 0; start < readable.length; start += scanChunk) {
    const batch = readable.slice(start, start + scanChunk);
    const output = await runGit(repository, ['cat-file', '--batch'], { input: batch.map((file) => `${file.id}\n`).join(''), maxBuffer: (scanBytes + 128) * scanChunk, timeout: 120_000 });
    let offset = 0;
    for (const file of batch) {
      const end = output.indexOf(0x0a, offset);
      if (end < 0) break;
      const header = output.toString('utf8', offset, end).split(' ');
      offset = end + 1;
      if (header[1] === 'missing') {
        notDownloaded += 1;
        continue;
      }
      const size = Number(header[2]);
      if (size <= scanBytes) {
        const extension = posix.extname(file.path);
        const text = output.toString('utf8', offset, offset + size);
        if (matchers.some((matcher) => matcher.extensions.includes(extension) && matcher.test(text))) found.add(file.path);
      }
      offset += size + 1;
    }
  }
  return { paths: found, notDownloaded, oversized };
}

/** Orders paths nearest first: by how deep a directory they share with any of the changed paths. */
export function byProximity(paths: readonly string[], changed: readonly string[]): string[] {
  const depthOf = new Map<string, number>();
  for (const path of changed) {
    const parts = path.split('/').slice(0, -1);
    for (let depth = 0; depth <= parts.length; depth += 1) {
      const directory = parts.slice(0, depth).join('/');
      depthOf.set(directory, Math.max(depthOf.get(directory) ?? 0, depth));
    }
  }
  const score = (path: string) => {
    let directory = path.includes('/') ? path.slice(0, path.lastIndexOf('/')) : '';
    for (;;) {
      const depth = depthOf.get(directory);
      if (depth !== undefined) return depth;
      if (!directory) return 0;
      directory = directory.includes('/') ? directory.slice(0, directory.lastIndexOf('/')) : '';
    }
  };
  return paths
    .map((path) => ({ path, score: score(path) }))
    .sort((left, right) => right.score - left.score || (left.path < right.path ? -1 : left.path > right.path ? 1 : 0))
    .map((entry) => entry.path);
}

const sourceFetches = new Map<string, Promise<void>>();

/**
 * Makes the source files of a revision readable locally so they can be searched, nearest to the changes first, within
 * the byte limit. Contents the repository already holds, such as those shared with an earlier revision, are not fetched
 * again. Concurrent calls for the same revision share one fetch; later calls can retry missing contents.
 */
export function prepareRevisionSources(repository: string, commit: string, revisionPaths: readonly string[], changed: readonly string[], limits: FetchLimits): Promise<void> {
  const key = `${repository}\0${commit}`;
  const known = sourceFetches.get(key);
  if (known) return known;
  const skip = new Set(changed);
  const wanted = byProximity(revisionPaths.filter((path) => isIndexInput(path) && !skip.has(path) && !isGeneratedPath(path)), changed);
  const running = fetchBlobs(repository, wanted.map((path) => ({ commit, path })), limits).then(
    () => undefined,
    () => undefined,
  );
  sourceFetches.set(key, running);
  void running.then(() => {
    if (sourceFetches.get(key) === running) sourceFetches.delete(key);
  });
  return running;
}

/** Forgets earlier source preparations. */
export const clearPreparedSources = () => sourceFetches.clear();
