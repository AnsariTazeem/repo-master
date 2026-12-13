import { deepStrictEqual, ok, strictEqual } from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { buildImpactReport, type ImpactReport } from '../src/server/analysis/impact/report.ts';
import { inspectLandedChanges } from '../src/server/git/index.ts';
import { buildGraph, type InputFile } from '../src/server/indexing/build-graph.ts';
import { indexRevision, type IndexStats } from '../src/server/indexing/index-revision.ts';
import { parseSource, type SourceParse } from '../src/server/indexing/parse-cache.ts';
import { isIndexInput, listRevisionFiles, readRevisionBlobs } from '../src/server/indexing/index.ts';
import { treeBlobs } from '../src/server/git/index.ts';
import { workspaceScope } from '../src/server/indexing/workspace-scope.ts';
import { indexerVersion } from '../src/server/indexing/types.ts';
import { forgetWorkspaces } from '../src/server/packages/index.ts';
import { openStore } from '../src/server/store/store.ts';
import { changedModuleCount, createDependentMonorepo, deepCaller, deepPath, modulePath } from './support/dependent-monorepo.ts';

let repo: Awaited<ReturnType<typeof createDependentMonorepo>>;
let gitRoot: string;
const repository = { owner: 'acme', name: 'mono', defaultBranch: 'main', merges: [] };

before(async () => {
  repo = await createDependentMonorepo();
  gitRoot = mkdtempSync(join(tmpdir(), 'repo-master-complete-'));
  mkdirSync(join(gitRoot, 'acme'));
  symlinkSync(repo.dir, join(gitRoot, 'acme', 'mono.git'));
});
after(() => {
  forgetWorkspaces();
  repo?.remove();
  rmSync(gitRoot, { recursive: true, force: true });
});

const merge = (number: number, revisions: { before: string; landed: string }) => ({ number, url: `https://github.com/acme/mono/pull/${number}`, ...revisions });
const budgets = { fanOut: 200, nodes: 1000 };

/** Publishes a snapshot of every source file of a commit, read and parsed one by one, as a reference to compare with. */
async function publishFullIndex(store: ReturnType<typeof openStore>, commit: string, changedPaths: string[], parses: Map<string, SourceParse | undefined>) {
  const paths = await listRevisionFiles(repo.dir, commit);
  const sources = paths.filter(isIndexInput);
  const ids = await treeBlobs(repo.dir, commit, sources);
  const files: InputFile[] = [];
  for (let start = 0; start < sources.length; start += 2000) {
    for (const blob of await readRevisionBlobs(repo.dir, commit, sources.slice(start, start + 2000))) {
      const key = `${ids.get(blob.path)}\0${blob.path}`;
      if (!parses.has(key)) parses.set(key, blob.text === undefined ? undefined : parseSource(blob.path, blob.text));
      files.push({ path: blob.path, parsed: parses.get(key) });
    }
  }
  const facts = buildGraph(files, paths, (await workspaceScope(repo.dir, commit))?.locator);
  const coverage = { directories: [], fileBudget: 0, fileCount: files.length, sourceFileCount: files.length, omittedFiles: 0, unresolvedCount: 0, externalCount: 0, outOfScopeCount: 0, gapCount: 0 };
  store.graph.publishSnapshot({ repository: 'acme/mono', commit, indexerVersion, facts, coverage, scope: changedPaths, durationMs: 0 });
  return files.length;
}

const dependentsOf = (report: ImpactReport) =>
  Object.fromEntries(report.findings.map((finding) => [finding.id, finding.dependents.map((item) => `${item.node.id}@${item.hops}`).sort()]));

test('every changed file of a large merge is analyzed and its dependents match a full index of the repository', async (context) => {
  ok(repo.totalSourceFiles >= 20_000, String(repo.totalSourceFiles));
  const record = merge(1, repo.first);
  const { files } = await inspectLandedChanges(repo.dir, repo.first.before, repo.first.landed);
  strictEqual(files.length, changedModuleCount);

  const store = openStore(':memory:', []);
  context.after(() => store.close());
  const report = (await buildImpactReport(repository, record, { gitRoot, graph: store.graph, depth: 5, ...budgets })) as ImpactReport;
  strictEqual(report.state, 'available');

  const symbolPaths = new Set(report.findings.filter((finding) => finding.changed.scope === 'symbol').map((finding) => finding.changed.path));
  strictEqual(symbolPaths.size, changedModuleCount, 'every changed file is analyzed at symbol level');
  for (let i = 0; i < changedModuleCount; i += 1) ok(symbolPaths.has(modulePath(i)), modulePath(i));

  const helper7 = report.findings.find((finding) => finding.changed.id === `symbol:${modulePath(7)}#helper7`)!;
  const names = helper7.dependents.map((item) => `${item.node.path}@${item.hops}`);
  ok(names.includes(`${deepPath}@1`), names.join(', '));
  ok(names.includes(`${deepCaller}@2`), names.join(', '));
  for (const [module, users] of repo.expected) {
    const found = new Set(report.findings.filter((finding) => finding.changed.path === module).flatMap((finding) => finding.dependents.map((item) => item.node.path)));
    for (const user of users) ok(found.has(user), `${user} depends on ${module}`);
  }

  const full = openStore(':memory:', []);
  context.after(() => full.close());
  const parses = new Map<string, SourceParse | undefined>();
  const changedPaths = files.map((file) => file.path);
  ok((await publishFullIndex(full, repo.first.landed, changedPaths, parses)) >= 20_000);
  await publishFullIndex(full, repo.first.before, changedPaths, parses);
  const reference = (await buildImpactReport(repository, record, { gitRoot, graph: full.graph, depth: 5, ...budgets })) as ImpactReport;
  deepStrictEqual(dependentsOf(report), dependentsOf(reference));
  const checked = (item: ImpactReport) => item.coverage.limits.filter((limit) => limit.kind.startsWith('dependents'));
  deepStrictEqual(checked(report), checked(reference));
  const [line] = checked(report);
  strictEqual(line.detail, `Checked ${line.count} files that import the changed code`);

  const shallow = (await buildImpactReport(repository, record, { gitRoot, graph: store.graph, ...budgets })) as ImpactReport;
  const shallowReference = (await buildImpactReport(repository, record, { gitRoot, graph: full.graph, ...budgets })) as ImpactReport;
  deepStrictEqual(dependentsOf(shallow), dependentsOf(shallowReference));
  deepStrictEqual(
    shallow.findings.map((finding) => finding.hidden),
    shallowReference.findings.map((finding) => finding.hidden),
  );
});

test('the second merge of a repository reuses the parses of unchanged files', async (context) => {
  const store = openStore(':memory:', []);
  context.after(() => store.close());
  const run = async (revisions: { before: string; landed: string }) => {
    const { files } = await inspectLandedChanges(repo.dir, revisions.before, revisions.landed);
    const stats: IndexStats = { parsed: 0, reused: 0, bytesRead: 0, rounds: 0 };
    for (const commit of [revisions.landed, revisions.before]) {
      await indexRevision({ graph: store.graph, repositoryPath: repo.dir, repository: 'acme/mono', commit, changedPaths: files.map((file) => file.path), stats });
    }
    return stats;
  };
  const first = await run(repo.first);
  ok(first.parsed > changedModuleCount, `${first.parsed} parsed`);
  const stored = store.graph.countParses('acme/mono');
  strictEqual(stored, first.parsed);

  const second = await run(repo.second);
  // Only the five modules changed again have contents no earlier index read.
  strictEqual(second.parsed, 5);
  ok(second.reused > 5, `${second.reused} reused`);
  strictEqual(store.graph.countParses('acme/mono'), stored + 5);
});
