import { deepStrictEqual, strictEqual } from 'node:assert/strict';
import { test } from 'node:test';
import type { EdgeKind, GraphEdge, GraphNode } from '../src/server/indexing/types.ts';
import { snapshotImpactGraph, traverseDependents, type ImpactGraph } from '../src/server/analysis/impact/traverse.ts';
import { openStore } from '../src/server/store/store.ts';

const span = (line: number) => ({ startLine: line, startColumn: 1, endLine: line, endColumn: 9, startOffset: line, endOffset: line + 8 });
const node = (name: string): GraphNode => ({
  id: `symbol:f.ts#${name}`, kind: 'function', name, path: 'f.ts', language: 'typescript', exported: true, exportNames: [name],
});
const edge = (kind: EdgeKind, from: string, to: string, line: number): GraphEdge => ({
  kind, source: `symbol:f.ts#${from}`, target: `symbol:f.ts#${to}`, path: 'f.ts', span: span(line), basis: 'syntax',
});

function memoryGraph(names: string[], edges: GraphEdge[]): ImpactGraph {
  const nodes = new Map(names.map((name) => [`symbol:f.ts#${name}`, node(name)]));
  return {
    node: (id) => nodes.get(id),
    incoming: (target, kinds, limit) => {
      const matches = edges.filter((candidate) => candidate.target === target && kinds.includes(candidate.kind));
      return { edges: matches.slice(0, limit), total: matches.length };
    },
  };
}

const chain = ['n0', 'n1', 'n2', 'n3', 'n4', 'n5', 'n6'];
const chainEdges = [
  ...chain.slice(1).map((name, index) => edge('calls', name, chain[index], index + 1)),
  edge('calls', 'n0', 'n6', 20),
];
const seed = 'symbol:f.ts#n0';

test('two hops by default; five on request; a cycle and the sixth layer stay out', () => {
  const graph = memoryGraph(chain, chainEdges);
  const two = traverseDependents(graph, seed);
  deepStrictEqual(two.dependents.map((item) => `${item.node.name}:${item.hops}`), ['n1:1', 'n2:2']);
  strictEqual(two.hidden.depth, 1);

  const five = traverseDependents(graph, seed, { depth: 5 });
  deepStrictEqual(five.dependents.map((item) => item.node.name), ['n1', 'n2', 'n3', 'n4', 'n5']);
  strictEqual(five.dependents.at(-1)!.path.length, 5);
  deepStrictEqual(five.dependents.at(-1)!.path.map((step) => step.span.startLine), [5, 4, 3, 2, 1]);
  strictEqual(five.hidden.depth, 1);

  strictEqual(traverseDependents(graph, seed, { depth: 99 }).budgets.depth, 5);
});

test('only calls, renders and imports are followed, and paths are shortest', () => {
  const graph = memoryGraph(['a', 'b', 'c', 'd'], [
    edge('calls', 'b', 'a', 1),
    edge('renders', 'c', 'a', 2),
    edge('calls', 'c', 'b', 3),
    edge('reexports', 'd', 'a', 4),
  ]);
  const result = traverseDependents(graph, 'symbol:f.ts#a', { depth: 3 });
  deepStrictEqual(result.dependents.map((item) => `${item.node.name}:${item.hops}:${item.path[0].kind}`), ['b:1:calls', 'c:1:renders']);
});

test('fan-out and node budgets report what they hide', () => {
  const hubs = ['a', 'p1', 'p2', 'p3', 'p4', 'p5'];
  const graph = memoryGraph(hubs, hubs.slice(1).map((name, index) => edge('calls', name, 'a', index + 1)));
  const fan = traverseDependents(graph, 'symbol:f.ts#a', { fanOut: 2 });
  strictEqual(fan.dependents.length, 2);
  strictEqual(fan.hidden.fanOut, 3);

  const cap = traverseDependents(graph, 'symbol:f.ts#a', { nodes: 3 });
  strictEqual(cap.dependents.length, 3);
  deepStrictEqual(cap.hidden, { fanOut: 0, nodes: 2, depth: 0 });
});

test('reads the same results from a stored snapshot', (context) => {
  const store = openStore(':memory:', []);
  context.after(() => store.close());
  const key = { repository: 'acme/app', commit: 'c'.repeat(40) };
  const names = ['n0', 'n1', 'n2'];
  store.graph.publishSnapshot({
    ...key,
    facts: { nodes: names.map(node), edges: [edge('calls', 'n1', 'n0', 1), edge('renders', 'n2', 'n1', 2)], gaps: [] },
    coverage: { directories: [], fileBudget: 1, fileCount: 1, sourceFileCount: 1, omittedFiles: 0, unresolvedCount: 0, externalCount: 0, outOfScopeCount: 0, gapCount: 0 },
    durationMs: 1,
  });
  const result = traverseDependents(snapshotImpactGraph(store.graph, key), seed);
  deepStrictEqual(result.dependents.map((item) => `${item.node.name}:${item.hops}:${item.path.map((step) => step.kind).join('>')}`), ['n1:1:calls', 'n2:2:renders>calls']);
  strictEqual(store.graph.readIncoming(key, 'symbol:f.ts#n0', { kinds: ['calls'], limit: 0 }).total, 1);
});
