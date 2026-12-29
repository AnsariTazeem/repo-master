import { createHash } from 'node:crypto';
import { totalmem } from 'node:os';
import { performance } from 'node:perf_hooks';
import { loadConfig } from '../config/index.ts';
import { type BlobFetchReport, fetchBlobs, missingBlobIds, runGit, treeBlobs } from '../git/index.ts';
import { buildGraph, type InputFile } from './build-graph.ts';
import { isGeneratedPath, prepareRevisionSources, searchGroups, searchRevision, siblingCandidates, type SearchSeed } from './dependent-search.ts';
import { isIndexInput, isReferenceTarget } from './file-kinds.ts';
import { SnapshotScopeChanged, type GraphStore, type PublishInput, type SnapshotRecord } from './graph-store.ts';
import { adapterConfigured, loadAdapters } from './languages/index.ts';
import { decodeParse, encodeParse, parseSource } from './parse-cache.ts';
import { blobSizes, isSourcePath, listRevisionFiles, maxBlobBytes, readBlobsById } from './revision-files.ts';
import { workspaceScope } from './workspace-scope.ts';
import { indexerVersion, type CoverageGap, type CoverageSummary, type GraphFacts } from './types.ts';

/** Limits on the files read, besides the changed files, to find what depends on them. */
export interface IndexBudgets {
  /** Most source bytes read for dependents. */
  maxBytes: number;
  /** Most dependent candidates read. */
  maxCandidates: number;
  /** Most source bytes fetched for the revision so it can be searched. */
  sourceFetchBytes: number;
}

/** Hops of dependents searched for; the deepest an impact view can ask for. */
export const searchDepth = 5;

/** Source bytes read for dependents when none is configured: a fiftieth of the server's memory, from 16 to 64 MiB. */
export const memoryBudgetBytes = () => Math.min(64 * 1024 * 1024, Math.max(16 * 1024 * 1024, Math.floor(totalmem() / 50)));

/** The configured limits, or the defaults sized from memory. */
export function indexBudgets(overrides: Partial<IndexBudgets> = {}): IndexBudgets {
  const { index } = loadConfig();
  return {
    maxBytes: overrides.maxBytes ?? index.maxBytes ?? memoryBudgetBytes(),
    maxCandidates: overrides.maxCandidates ?? index.maxCandidates,
    sourceFetchBytes: overrides.sourceFetchBytes ?? index.sourceFetchBytes,
  };
}

export interface IndexRevisionOptions {
  graph: GraphStore;
  /** Path to the local Git repository. */
  repositoryPath: string;
  /** `owner/name`. */
  repository: string;
  /** Full commit ID. */
  commit: string;
  /** Changed paths at the commit. Read from Git when omitted. */
  changedPaths?: string[];
  budgets?: Partial<IndexBudgets>;
  /** File contents already fetched for the merge this commit belongs to. Without it, the changed files are fetched here. */
  blobs?: BlobFetchReport;
  /** Fetch additional source blobs in the background worker before searching the revision. */
  prepareSources?: boolean;
  /** Receives the work done, for measurement. */
  stats?: IndexStats;
}

export interface IndexStats {
  /** Source files read and parsed in this build. */
  parsed: number;
  /** Source files whose stored parse of the same blob was used. */
  reused: number;
  /** Bytes of source read from Git. */
  bytesRead: number;
  /** Search rounds run. */
  rounds: number;
}

export interface IndexRevisionResult {
  snapshot: SnapshotRecord;
  /** False when the snapshot already existed and nothing was written. */
  created: boolean;
}

/** Paths changed by a commit compared to its first parent, or to the empty tree at the root. */
export async function readChangedPaths(repositoryPath: string, commit: string): Promise<string[]> {
  const flags = ['--no-ext-diff', '--no-textconv', '--no-renames', '--name-only', '--diff-filter=ACMRT', '-z'];
  const output = await runGit(repositoryPath, ['diff', ...flags, `${commit}^1`, commit, '--']).catch(() =>
    runGit(repositoryPath, ['diff-tree', '--root', '--no-commit-id', '-r', ...flags, commit, '--']),
  );
  return output.toString('utf8').split('\0').filter(Boolean);
}

/** A short identifier of a set of changed paths, to tell which builds can share work. */
export const changeKey = (paths: readonly string[]) => createHash('sha1').update([...new Set(paths)].sort().join('\0')).digest('hex').slice(0, 16);

const mebibyte = 1024 * 1024;
const maxSourceFiles = 1_000_000;
const skipReasons: Record<string, string> = {
  'too-large': `it is over the ${maxBlobBytes / mebibyte} MiB per-file size cap`,
  binary: 'it is not valid UTF-8 text',
  missing: 'its contents are not downloaded',
  'fetch-limit': 'its contents were not fetched within the fetch limit',
};

/** Indexes one commit into a published snapshot. A snapshot that already covers the changes is returned unchanged. */
export async function indexRevision(options: IndexRevisionOptions): Promise<IndexRevisionResult> {
  for (let retry = 0; ; retry += 1) {
    const built = await buildRevisionSnapshot(options);
    if ('existing' in built) return { snapshot: built.existing, created: false };
    try {
      return options.graph.publishSnapshot(built.input);
    } catch (error) {
      if (!(error instanceof SnapshotScopeChanged) || retry >= 2) throw error;
    }
  }
}

/** Indexes one commit without publishing it, so the caller can publish several snapshots together. */
export async function buildRevisionSnapshot(
  options: IndexRevisionOptions,
): Promise<{ existing: SnapshotRecord } | { input: PublishInput }> {
  const { graph, repositoryPath, repository, commit } = options;
  const stats = options.stats ?? { parsed: 0, reused: 0, bytesRead: 0, rounds: 0 };
  const requested = options.changedPaths ?? (await readChangedPaths(repositoryPath, commit));
  const existing = graph.findSnapshot({ repository, commit });
  const known = existing ? (graph.readScope({ repository, commit }) ?? []) : [];
  const refresh = options.prepareSources && (existing?.coverage.search?.notDownloaded ?? 0) > 0;
  if (existing && !refresh && requested.every((path) => known.includes(path))) return { existing };
  // A snapshot built for another merge that shares this revision is rebuilt to cover both.
  const changedPaths = [...new Set([...known, ...requested])].sort();

  const started = performance.now();
  const budgets = indexBudgets(options.budgets);
  const revisionPaths = await listRevisionFiles(repositoryPath, commit);
  const present = new Set(revisionPaths);
  const monorepo = await workspaceScope(repositoryPath, commit);
  const seeds = changedPaths.filter((path) => present.has(path) && (isIndexInput(path) || isReferenceTarget(path)));
  const seedSet = new Set(seeds);

  const fetched = options.blobs ?? (await fetchBlobs(repositoryPath, seeds.filter(isIndexInput).map((path) => ({ commit, path }))));
  const overLimit = new Set(fetched.skipped.filter((item) => item.commit === commit && item.reason === 'limit').map((item) => item.path));

  if (options.prepareSources) {
    await prepareRevisionSources(repositoryPath, commit, revisionPaths, changedPaths, { maxBytes: budgets.sourceFetchBytes, maxFiles: maxSourceFiles });
  }

  let absentBlobs: Promise<Set<string>> | undefined;
  /** Blob IDs of the revision whose contents are not stored locally, read once after the sources were fetched. */
  const notStored = () => (absentBlobs ??= missingBlobIds(repositoryPath, commit));

  const inputs = new Map<string, InputFile>();
  const grammarFailures: Array<{ language: string; reason: string }> = [];
  let notFetched = 0;

  /** Reads the files, taking the parse of each source blob from the store when an earlier index kept one. */
  const load = async (paths: readonly string[]) => {
    const ids = await treeBlobs(repositoryPath, commit, [...paths]);
    const missing: Array<{ path: string; id: string }> = [];
    for (const path of paths) {
      const id = ids.get(path);
      if (!id) {
        inputs.set(path, { path, skipped: skipReasons.missing });
        continue;
      }
      if (isSourcePath(path)) {
        const stored = graph.readParse(repository, id, path);
        const parsed = stored ? decodeParse(path, stored) : undefined;
        if (parsed) {
          stats.reused += 1;
          inputs.set(path, { path, parsed });
          continue;
        }
      }
      missing.push({ path, id });
    }
    const absentIds = await notStored();
    const absent = missing.filter((file) => absentIds.has(file.id));
    for (const { path } of absent) {
      if (overLimit.has(path)) notFetched += 1;
      inputs.set(path, { path, skipped: overLimit.has(path) ? skipReasons['fetch-limit'] : skipReasons.missing });
    }
    const readable = missing.filter((file) => !absentIds.has(file.id));
    for (let start = 0; start < readable.length; start += 100) {
      const batch = readable.slice(start, start + 100);
      grammarFailures.push(...(await loadAdapters(batch.map((file) => file.path))));
      const blobs = await readBlobsById(repositoryPath, batch);
      for (const [index, blob] of blobs.entries()) {
        const { path, id } = batch[index];
        const skipped = blob.skipped === 'missing' && overLimit.has(path) ? 'fetch-limit' : blob.skipped;
        if (skipped === 'fetch-limit') notFetched += 1;
        if (blob.text === undefined) {
          inputs.set(path, { path, ...(skipped ? { skipped: skipReasons[skipped] } : {}) });
          continue;
        }
        stats.bytesRead += Buffer.byteLength(blob.text);
        let parsed: ReturnType<typeof parseSource>;
        try {
          parsed = isSourcePath(path) ? parseSource(path, blob.text) : undefined;
        } catch {
          inputs.set(path, { path, skipped: `it could not be parsed as ${adapterConfigured(path)?.name ?? 'source code'}` });
          continue;
        }
        if (parsed) {
          stats.parsed += 1;
          graph.saveParse(repository, id, path, encodeParse(parsed));
          inputs.set(path, { path, parsed });
        } else inputs.set(path, { path, text: blob.text });
      }
    }
  };

  await load(seeds.filter(isIndexInput));
  // load() already resolved this per-revision missing-object memo, after
  // source preparation. Avoid extra speculative native work for known sparse
  // data, without another Git query or any completeness assumption.
  const mayCompactSearches = (await notStored()).size === 0;
  for (const path of seeds) if (!inputs.has(path)) inputs.set(path, { path });

  const assemble = (): GraphFacts => buildGraph([...inputs.values()], revisionPaths, monorepo?.locator);
  const unchecked = new Map<string, string>();
  let notDownloaded = 0;
  let oversized = 0;
  let admittedBytes = 0;
  let admitted = 0;
  let facts: GraphFacts;
  async function admit(fresh: string[]) {
    if (!fresh.length) return;
    const ids = await treeBlobs(repositoryPath, commit, fresh);
    const absentIds = await notStored();
    const sizes = await blobSizes(repositoryPath, [...ids.values()].filter((id) => !absentIds.has(id)));
    const take: string[] = [];
    for (const path of fresh) {
      const size = sizes.get(ids.get(path) ?? '');
      if (size === undefined) unchecked.set(path, 'its contents are not downloaded');
      else if (size > maxBlobBytes) unchecked.set(path, `it is over the ${maxBlobBytes / mebibyte} MiB per-file size cap`);
      else if (admitted >= budgets.maxCandidates) unchecked.set(path, `the limit of ${budgets.maxCandidates} files read for dependents was reached`);
      else if (admittedBytes + size > budgets.maxBytes) unchecked.set(path, `the limit of ${Math.round(budgets.maxBytes / mebibyte)} MiB read for dependents was reached`);
      else {
        admitted += 1;
        admittedBytes += size;
        take.push(path);
      }
    }
    await load(take);
    for (const path of take) {
      const reason = inputs.get(path)?.skipped;
      if (reason) unchecked.set(path, reason);
    }
  }

  if (existing && known.length) {
    const key = { repository, commit };
    const preserved = new Set<string>();
    let earlier = known;
    for (let hop = 0; hop < searchDepth && earlier.length; hop += 1) {
      earlier = graph.readImporters(key, earlier).filter((path) => !seedSet.has(path) && !preserved.has(path));
      for (const path of earlier) preserved.add(path);
    }
    await admit([...preserved]);
  }
  facts = assemble();
  let frontier = seeds;
  const confirmed = new Set<string>();

  for (let round = 1; round <= searchDepth && frontier.length > 0; round += 1) {
    stats.rounds = round;
    const infos: SearchSeed[] = frontier.map((path) => {
      const input = inputs.get(path);
      return { path, ...(input?.parsed?.kind === 'adapter' ? { unit: input.parsed.source.parsed.unit } : {}) };
    });
    const outcome = await searchRevision(repositoryPath, commit, searchGroups(infos, monorepo?.locator), mayCompactSearches);
    notDownloaded = Math.max(notDownloaded, outcome.notDownloaded);
    oversized = Math.max(oversized, outcome.oversized);
    const found = new Set([...outcome.paths, ...siblingCandidates(infos, revisionPaths)]);
    const fresh = [...found]
      .filter((path) => present.has(path) && !inputs.has(path) && !unchecked.has(path) && isIndexInput(path) && !isGeneratedPath(path))
      .sort();

    if (fresh.length) {
      await admit(fresh);
      facts = assemble();
    }

    // A file depends on the frontier when it uses a node that lives in one of the frontier's files.
    const frontierSet = new Set(frontier);
    const pathOf = new Map(facts.nodes.map((node) => [node.id, node.path]));
    const next = new Set<string>();
    for (const edge of facts.edges) {
      const target = pathOf.get(edge.target);
      if (target !== undefined && frontierSet.has(target) && edge.path !== target && !seedSet.has(edge.path) && !confirmed.has(edge.path)) next.add(edge.path);
    }
    for (const path of next) confirmed.add(path);
    frontier = [...next].sort();
  }

  for (const failure of grammarFailures) {
    facts.gaps.push({ kind: 'unreadable-file', path: '', detail: `${failure.language} support could not be loaded: ${failure.reason}` });
  }
  for (const [path, reason] of [...unchecked].slice(0, 1000)) {
    facts.gaps.push({ kind: 'budget', path, detail: `Not checked because ${reason}` });
  }
  if (notFetched > 0) {
    facts.gaps.push({
      kind: 'budget',
      path: '',
      detail: `${notFetched} files were not fetched within the limit of ${fetched.limits.maxBytes} bytes or ${fetched.limits.maxFiles} files`,
    });
  }
  if (notDownloaded > 0) {
    facts.gaps.push({ kind: 'budget', path: '', detail: `${notDownloaded} source files are not downloaded, so they were not searched for dependents` });
  }

  const count = (...kinds: CoverageGap['kind'][]) => facts.gaps.filter((gap) => kinds.includes(gap.kind)).length;
  const coverage: CoverageSummary = {
    directories: [...new Set(seeds.map((path) => (path.includes('/') ? path.slice(0, path.lastIndexOf('/')) : '')))].sort(),
    fileBudget: budgets.maxCandidates,
    fileCount: inputs.size,
    sourceFileCount: [...inputs.keys()].filter(isSourcePath).length,
    omittedFiles: unchecked.size,
    unresolvedCount: count('unresolved-module', 'unresolved-export', 'dynamic-import'),
    externalCount: count('external-module'),
    outOfScopeCount: count('out-of-scope'),
    gapCount: facts.gaps.length,
    search: { checked: admitted, bytes: admittedBytes, unchecked: unchecked.size, notDownloaded, ...(oversized ? { oversized } : {}) },
  };
  return {
    input: {
      repository, commit, indexerVersion, facts, coverage, scope: changedPaths,
      refreshSnapshotId: refresh ? existing?.id : undefined, durationMs: performance.now() - started,
    },
  };
}
