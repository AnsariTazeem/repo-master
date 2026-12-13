import { deepStrictEqual, strictEqual, throws } from 'node:assert/strict';
import { test } from 'node:test';
import { buildGraph } from '../src/server/indexing/build-graph.ts';
import { SnapshotScopeChanged, type PublishInput } from '../src/server/indexing/graph-store.ts';
import { indexerVersion, type CoverageSummary } from '../src/server/indexing/types.ts';
import { openStore } from '../src/server/store/store.ts';

const files = [
  { path: 'a.ts', text: "import { b } from './b';\nexport function a() { return b(); }\n" },
  { path: 'b.ts', text: "import { c } from './c';\nexport function b() { return c(); }\n" },
  { path: 'c.ts', text: 'export function c() { return 1; }\n' },
];
const coverage: CoverageSummary = {
  directories: [], fileBudget: 600, fileCount: 3, sourceFileCount: 3, omittedFiles: 0,
  unresolvedCount: 0, externalCount: 0, outOfScopeCount: 0, gapCount: 0,
};
const key = { repository: 'acme/app', commit: 'a'.repeat(40) };
const input = (): PublishInput => ({ ...key, facts: buildGraph(files, files.map((file) => file.path)), coverage, durationMs: 5 });

test('publishes a snapshot once and treats re-indexing the same snapshot as a no-op', () => {
  const store = openStore(':memory:', []);
  const first = store.graph.publishSnapshot(input());
  const second = store.graph.publishSnapshot(input());
  strictEqual(first.created, true);
  strictEqual(second.created, false);
  strictEqual(second.snapshot.id, first.snapshot.id);
  strictEqual(first.snapshot.indexerVersion, indexerVersion);
  strictEqual(store.graph.readNodes(key, {}).length, 6);
  strictEqual(store.graph.findSnapshot({ ...key, commit: 'b'.repeat(40) }), undefined);
  strictEqual(store.graph.findSnapshot({ ...key, indexerVersion: 'other' }), undefined);
  store.close();
});

test('a failed publish leaves no partial snapshot', () => {
  const store = openStore(':memory:', []);
  const broken = input();
  broken.facts.edges.push({ ...broken.facts.edges[0], target: 'file:missing.ts' });
  throws(() => store.graph.publishSnapshot(broken));
  strictEqual(store.graph.findSnapshot(key), undefined);
  strictEqual(store.graph.publishSnapshot(input()).created, true);
  store.close();
});

test('a concurrent snapshot cannot replace a stored scope with a narrower one', (context) => {
  const store = openStore(':memory:', []);
  context.after(() => store.close());
  const { graph } = store;
  graph.publishSnapshot({ ...input(), scope: ['a.ts'] });
  throws(() => graph.publishSnapshot({ ...input(), scope: ['b.ts'] }), SnapshotScopeChanged);
  deepStrictEqual(graph.readScope(key), ['a.ts']);
  graph.publishSnapshot({ ...input(), scope: ['a.ts', 'b.ts'] });
  strictEqual(graph.publishSnapshot({ ...input(), scope: ['b.ts'] }).created, false);
  deepStrictEqual(graph.readScope(key), ['a.ts', 'b.ts']);
});

test('reads bounded slices by direction, relation kind, depth and node budget', () => {
  const store = openStore(':memory:', []);
  store.graph.publishSnapshot(input());
  const seed = 'symbol:b.ts#b';

  const outbound = store.graph.readSlice({ ...key, seeds: [seed], direction: 'outbound', maxDepth: 1 });
  deepStrictEqual(outbound.nodes.map((node) => node.id).sort(), ['symbol:b.ts#b', 'symbol:c.ts#c']);
  deepStrictEqual(outbound.edges.map((edge) => edge.kind), ['calls']);
  strictEqual(outbound.truncated, true);

  const inbound = store.graph.readSlice({ ...key, seeds: [seed], direction: 'inbound', maxDepth: 3 });
  deepStrictEqual(inbound.nodes.map((node) => node.id).sort(), ['symbol:a.ts#a', 'symbol:b.ts#b']);
  strictEqual(inbound.truncated, false);

  const imports = store.graph.readSlice({ ...key, seeds: ['file:a.ts'], direction: 'outbound', kinds: ['imports'], maxDepth: 3 });
  deepStrictEqual(imports.nodes.map((node) => node.id).sort(), ['file:a.ts', 'file:b.ts', 'file:c.ts']);

  const capped = store.graph.readSlice({ ...key, seeds: [seed], maxNodes: 2, maxDepth: 3 });
  strictEqual(capped.nodes.length, 2);
  strictEqual(capped.truncated, true);
  strictEqual(capped.edges.every((edge) => capped.nodes.some((node) => node.id === edge.target)), true);
  throws(() => store.graph.readSlice({ ...key, commit: 'c'.repeat(40), seeds: [seed] }), /No index/);
  store.close();
});
