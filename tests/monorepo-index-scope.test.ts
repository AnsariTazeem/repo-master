import { ok, strictEqual } from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { fileNodeId } from '../src/server/indexing/index.ts';
import { indexRevision } from '../src/server/indexing/index-revision.ts';
import { forgetWorkspaces } from '../src/server/packages/index.ts';
import { openStore } from '../src/server/store/store.ts';
import { createSyntheticMonorepo, packageDir } from './support/synthetic-monorepo.ts';

let repo: Awaited<ReturnType<typeof createSyntheticMonorepo>>;
before(async () => {
  repo = await createSyntheticMonorepo({ packages: 12, filesPerPackage: 40 });
});
after(() => {
  forgetWorkspaces();
  repo.remove();
});

test('a merge indexes its package and the packages that depend on it, and reports what was left out', async (context) => {
  const store = openStore(':memory:', []);
  context.after(() => store.close());
  const options = { graph: store.graph, repositoryPath: repo.dir, repository: 'acme/mono', commit: repo.landed, changedPaths: repo.changedPaths, fileBudget: 100 };
  const { snapshot } = await indexRevision(options);

  strictEqual(snapshot.coverage.fileCount, 100);
  ok(snapshot.coverage.omittedFiles > 0);
  const nodesIn = (directory: number) => store.graph.readNodes(options, { path: `${packageDir(directory)}/src/index.ts` }).length;
  ok(nodesIn(5) > 0, 'the changed package is indexed');
  ok(nodesIn(6) > 0, 'a package that depends on it is indexed');
  strictEqual(nodesIn(0), 0, 'an unrelated package is not indexed');

  const budget = store.graph.readGaps(options).find((gap) => gap.kind === 'budget');
  ok(budget?.detail.includes('left out by package'), budget?.detail);
  ok(budget?.detail.includes(packageDir(7)), budget?.detail);
});

test('imports between packages by name and by path alias become file edges', async (context) => {
  const store = openStore(':memory:', []);
  context.after(() => store.close());
  const options = { graph: store.graph, repositoryPath: repo.dir, repository: 'acme/mono', commit: repo.landed, changedPaths: repo.changedPaths, fileBudget: 200 };
  await indexRevision(options);
  const sources = (path: string) =>
    store.graph.readIncoming(options, fileNodeId(path), { kinds: ['imports'], limit: 50 }).edges.map((edge) => edge.path).sort();
  // Packages six and eight import package five by name and through the alias.
  ok(sources(`${packageDir(5)}/src/index.ts`).includes(`${packageDir(6)}/src/index.ts`), 'name import');
  ok(sources(`${packageDir(5)}/src/index.ts`).includes(`${packageDir(8)}/src/index.ts`), 'alias import');
});

test('imports of packages outside the index scope are reported as out of scope, not external', async (context) => {
  const store = openStore(':memory:', []);
  context.after(() => store.close());
  const options = { graph: store.graph, repositoryPath: repo.dir, repository: 'acme/mono', commit: repo.landed, changedPaths: repo.changedPaths, fileBudget: 200 };
  await indexRevision(options);
  const gap = store.graph.readGaps(options).find((item) => item.path === `${packageDir(5)}/src/added.ts` && item.specifier === '@mono/pkg-03');
  strictEqual(gap?.kind, 'out-of-scope');
});
