// Integration check against the public Rocket.Chat fixture. Populate it with `npm run fixture:fetch`.
import { fixtureCatalog, fixtureGitRoot } from './support/repository-fixtures.ts';
import { ok, strictEqual } from 'node:assert/strict';
import { test } from 'node:test';
import { inspectLandedChanges } from '../src/server/git/index.ts';
import { indexRevision } from '../src/server/indexing/index-revision.ts';
import { localRepositoryPath } from '../src/server/merges/inventory.ts';
import { openStore } from '../src/server/store/store.ts';

const gitRoot = fixtureGitRoot;
const room = 'apps/meteor/client/views/room';

test('Rocket.Chat #40991 landed revision has the room opener edges', async (context) => {
  const [repository] = fixtureCatalog;
  const merge = repository.merges.find((item) => item.number === 40991)!;
  const store = openStore(':memory:', []);
  context.after(() => store.close());

  const key = { repository: 'RocketChat/Rocket.Chat', commit: merge.landed };
  const repositoryPath = localRepositoryPath(gitRoot, repository);
  // Like the index worker, scope the index by the merge's landed changes, not by the commit's parent.
  const changedPaths = (await inspectLandedChanges(repositoryPath, merge.before, merge.landed)).files
    .filter((file) => file.status !== 'D')
    .map((file) => file.path);
  const started = performance.now();
  const { snapshot } = await indexRevision({ graph: store.graph, repositoryPath, changedPaths, ...key });
  const elapsed = Math.round(performance.now() - started);
  const { coverage } = snapshot;
  context.diagnostic(
    `indexed ${coverage.fileCount} files (${coverage.sourceFileCount} TypeScript) in ${elapsed} ms; ` +
      `${coverage.unresolvedCount} unresolved, ${coverage.outOfScopeCount} out of scope, ${coverage.externalCount} external`,
  );

  const symbol = (file: string, name: string) => `symbol:${room}/${file}#${name}`;
  const slice = (seed: string, direction: 'outbound' | 'inbound' = 'outbound') =>
    store.graph.readSlice({ ...key, seeds: [seed], direction, maxDepth: 1, maxEdgesPerNode: 200 });
  const has = (seed: string, kind: string, target: string, basis?: string) =>
    slice(seed).edges.some((edge) => edge.kind === kind && edge.target === target && edge.source === seed && (!basis || edge.basis === basis));

  const route = symbol('RoomRoute.tsx', 'RoomRoute');
  ok(has(route, 'renders', symbol('RoomOpener.tsx', 'RoomOpener')), 'RoomRoute renders RoomOpener');
  ok(has(route, 'renders', symbol('RoomOpenerEmbedded.tsx', 'RoomOpenerEmbedded')), 'RoomRoute renders RoomOpenerEmbedded');
  for (const [file, name] of [['RoomOpener.tsx', 'RoomOpener'], ['RoomOpenerEmbedded.tsx', 'RoomOpenerEmbedded']]) {
    const opener = symbol(file, name);
    ok(has(opener, 'calls', symbol('hooks/useOpenRoom.ts', 'useOpenRoom')), `${name} calls useOpenRoom`);
    ok(has(opener, 'renders', symbol('providers/RoomProvider.tsx', 'RoomProvider'), 'lazy-binding'), `${name} renders RoomProvider`);
  }
  ok(has(symbol('RoomOpener.tsx', 'RoomProvider'), 'lazy-imports', symbol('providers/RoomProvider.tsx', 'RoomProvider')));

  ok(coverage.fileCount > 0 && coverage.fileCount <= coverage.fileBudget);
  strictEqual(coverage.directories.includes(`${room}/hooks`), true);
});
