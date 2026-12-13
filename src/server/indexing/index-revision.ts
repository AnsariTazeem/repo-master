import { performance } from 'node:perf_hooks';
import { type BlobFetchReport, fetchBlobs, runGit } from '../git/index.ts';
import { buildGraph } from './build-graph.ts';
import { loadAdapters } from './languages/index.ts';
import type { GraphStore, PublishInput, SnapshotRecord } from './graph-store.ts';
import { isIndexInput } from './file-kinds.ts';
import { defaultFileBudget, isSourcePath, listRevisionFiles, readRevisionBlobs, selectScope } from './revision-files.ts';
import { workspaceScope } from './workspace-scope.ts';
import { indexerVersion, type CoverageGap, type CoverageSummary } from './types.ts';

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
  fileBudget?: number;
  /** File contents already fetched for the merge this commit belongs to. Without it, the index scope is fetched here. */
  blobs?: BlobFetchReport;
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

/** A sentence tail naming the packages that lost the most files to the budget. */
function leftOutDetail(omitted: Array<{ package: string; files: number }> | undefined): string {
  if (!omitted?.length) return '';
  const shown = omitted.slice(0, 5).map((entry) => `${entry.package || 'repository root'} (${entry.files})`);
  return `; left out by package: ${shown.join(', ')}${omitted.length > 5 ? `, and ${omitted.length - 5} more` : ''}`;
}

/** Indexes one commit into a published snapshot. A snapshot that already exists is returned unchanged. */
export async function indexRevision(options: IndexRevisionOptions): Promise<IndexRevisionResult> {
  const built = await buildRevisionSnapshot(options);
  if ('existing' in built) return { snapshot: built.existing, created: false };
  return options.graph.publishSnapshot(built.input);
}

/** Indexes one commit without publishing it, so the caller can publish several snapshots together. */
export async function buildRevisionSnapshot(
  options: IndexRevisionOptions,
): Promise<{ existing: SnapshotRecord } | { input: PublishInput }> {
  const { graph, repositoryPath, repository, commit } = options;
  const existing = graph.findSnapshot({ repository, commit });
  if (existing) return { existing };

  const started = performance.now();
  const revisionPaths = await listRevisionFiles(repositoryPath, commit);
  const changedPaths = options.changedPaths ?? (await readChangedPaths(repositoryPath, commit));
  const monorepo = await workspaceScope(repositoryPath, commit);
  const scope = selectScope(revisionPaths, changedPaths, options.fileBudget ?? defaultFileBudget, monorepo?.packages);
  const sourcePaths = scope.files.filter(isIndexInput);
  const fetched = options.blobs ?? (await fetchBlobs(repositoryPath, sourcePaths.map((path) => ({ commit, path }))));
  const overLimit = new Set(fetched.skipped.filter((item) => item.commit === commit && item.reason === 'limit').map((item) => item.path));
  const blobs = (await readRevisionBlobs(repositoryPath, commit, sourcePaths)).map((blob) =>
    blob.skipped === 'missing' && overLimit.has(blob.path) ? { path: blob.path, skipped: 'fetch-limit' as const } : blob,
  );
  const grammarFailures = await loadAdapters(sourcePaths);
  const facts = buildGraph(
    [...blobs, ...scope.files.filter((path) => !isIndexInput(path)).map((path) => ({ path }))],
    revisionPaths,
    monorepo?.locator,
  );
  for (const failure of grammarFailures) {
    facts.gaps.push({ kind: 'unreadable-file', path: '', detail: `${failure.language} support could not be loaded: ${failure.reason}` });
  }
  if (scope.omitted > 0) {
    facts.gaps.push({
      kind: 'budget',
      path: '',
      detail: `${scope.omitted} nearby files were left out by the ${scope.fileBudget}-file budget${leftOutDetail(scope.omittedByPackage)}`,
    });
  }

  const notFetched = blobs.filter((blob) => blob.skipped === 'fetch-limit').length;
  if (notFetched > 0) {
    facts.gaps.push({
      kind: 'budget',
      path: '',
      detail: `${notFetched} files were not fetched within the limit of ${fetched.limits.maxBytes} bytes or ${fetched.limits.maxFiles} files`,
    });
  }

  const count = (...kinds: CoverageGap['kind'][]) => facts.gaps.filter((gap) => kinds.includes(gap.kind)).length;
  const coverage: CoverageSummary = {
    directories: scope.directories,
    fileBudget: scope.fileBudget,
    fileCount: scope.files.length,
    sourceFileCount: scope.files.filter(isSourcePath).length,
    omittedFiles: scope.omitted,
    unresolvedCount: count('unresolved-module', 'unresolved-export', 'dynamic-import'),
    externalCount: count('external-module'),
    outOfScopeCount: count('out-of-scope'),
    gapCount: facts.gaps.length,
  };
  return { input: { repository, commit, indexerVersion, facts, coverage, durationMs: performance.now() - started } };
}
