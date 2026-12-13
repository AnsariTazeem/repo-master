import { deepStrictEqual, ok, strictEqual } from 'node:assert/strict';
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

const entry = (n: number) => `${packageDir(n)}/src/index.ts`;

test('a changed package entry indexes the packages that import it by name and by path alias, and nothing else', async (context) => {
  const store = openStore(':memory:', []);
  context.after(() => store.close());
  const options = { graph: store.graph, repositoryPath: repo.dir, repository: 'acme/mono', commit: repo.landed, changedPaths: [entry(5)], budgets: { maxCandidates: 100 } };
  const { snapshot } = await indexRevision(options);

  const sources = (path: string) =>
    store.graph.readIncoming(options, fileNodeId(path), { kinds: ['imports'], limit: 50 }).edges.map((edge) => edge.path).sort();
  // Packages six and seven import package five by name, package eight through the alias.
  deepStrictEqual(sources(entry(5)), [entry(6), entry(7), entry(8)]);
  ok(store.graph.readNodes(options, { path: entry(11) }).length > 0, 'dependents of dependents are indexed');
  strictEqual(store.graph.readNodes(options, { path: entry(0) }).length, 0, 'an unrelated package is not indexed');
  strictEqual(store.graph.readNodes(options, { path: `${packageDir(5)}/src/d01/f1.ts` }).length, 0, 'files of the changed package that do not import it are not indexed');
  strictEqual(snapshot.coverage.search?.unchecked, 0);
});

test('imports of packages that were not read are reported as out of scope, not external', async (context) => {
  const store = openStore(':memory:', []);
  context.after(() => store.close());
  const options = { graph: store.graph, repositoryPath: repo.dir, repository: 'acme/mono', commit: repo.landed, changedPaths: repo.changedPaths };
  await indexRevision(options);
  const gap = store.graph.readGaps(options).find((item) => item.path === `${packageDir(5)}/src/added.ts` && item.specifier === '@mono/pkg-03');
  strictEqual(gap?.kind, 'out-of-scope');
});
