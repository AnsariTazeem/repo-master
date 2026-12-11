import { deepStrictEqual, ok, strictEqual } from 'node:assert/strict';
import { test } from 'node:test';
import { edgeLevels, strongestEdges, writeEdgeColors, writeEdgePositions } from '../src/client/edge-lines.ts';
import type { Graph3dEdge, Graph3dNode } from '../src/client/graph-3d.ts';

const node = (id: string, size: number) => ({ id, size }) as Graph3dNode;
const edge = (from: string, to: string, kind: Graph3dEdge['kind'] = 'parent'): Graph3dEdge => ({ from, to, kind });

test('all edges are kept when they fit the limit', () => {
  const edges = [edge('a', 'b'), edge('b', 'c')];
  deepStrictEqual(strongestEdges({ nodes: [] }, edges, 5), edges);
});

test('the strongest edges survive a limit: impact edges first, then edges between larger nodes, in the original order', () => {
  const nodes = [node('a', 1), node('b', 1), node('c', 1.6), node('d', 1.6), node('e', 0.5)];
  const edges = [edge('a', 'b'), edge('c', 'd'), edge('a', 'e'), edge('b', 'e', 'impact'), edge('a', 'c')];
  deepStrictEqual(strongestEdges({ nodes }, edges, 3), [edge('c', 'd'), edge('b', 'e', 'impact'), edge('a', 'c')]);
  deepStrictEqual(strongestEdges({ nodes }, edges, 1), [edge('b', 'e', 'impact')]);
});

test('edge colours cover both vertices and dim the edges outside the focus', () => {
  const edges = [edge('a', 'b'), edge('b', 'c', 'impact')];
  const colours = new Float32Array(edges.length * 6);
  strictEqual(writeEdgeColors(colours, edges, () => true), 12);
  deepStrictEqual([...colours.slice(0, 3)], [...colours.slice(3, 6)]);
  const bright = colours[6];
  writeEdgeColors(colours, edges, (item) => item.kind === 'parent');
  ok(colours[6] < bright && colours[6] > 0);
  ok(Math.abs(colours[6] / bright - edgeLevels.dim / edgeLevels.impact) < 1e-3);
});

test('edge positions follow the nodes and grow with progress', () => {
  const positions = new Float32Array([0, 0, 0, 10, 20, 30]);
  const target = new Float32Array(12);
  writeEdgePositions(target, [[0, 1], [-1, 1]], positions, (index) => (index === 0 ? 0.5 : 1));
  deepStrictEqual([...target.slice(0, 6)], [0, 0, 0, 5, 10, 15]);
  deepStrictEqual([...target.slice(6)], [0, 0, 0, 0, 0, 0]);
  writeEdgePositions(target, [[0, 1]], positions, () => 1);
  deepStrictEqual([...target.slice(3, 6)], [10, 20, 30]);
});

test('three thousand edges are rewritten well within one frame', () => {
  const nodes = 1000;
  const positions = Float32Array.from({ length: nodes * 3 }, (_, index) => index % 97);
  const ends = Array.from({ length: 3000 }, (_, index) => [index % nodes, (index * 7 + 1) % nodes] as const);
  const target = new Float32Array(ends.length * 6);
  writeEdgePositions(target, ends, positions, () => 1);
  let perFrame = Infinity;
  for (let round = 0; round < 5; round += 1) {
    const started = performance.now();
    for (let frame = 0; frame < 60; frame += 1) writeEdgePositions(target, ends, positions, () => 1);
    perFrame = Math.min(perFrame, (performance.now() - started) / 60);
  }
  ok(perFrame < 4, `${perFrame.toFixed(2)} ms per frame`);
});
