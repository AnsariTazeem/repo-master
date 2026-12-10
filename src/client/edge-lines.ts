import { Color } from 'three';
import type { Graph3d, Graph3dEdge } from './graph-3d.ts';

/** Colour of each kind of edge at full brightness. */
export const edgeColors = { parent: '#64748b', impact: '#f59e0b' } as const;
/** Brightness of an edge outside the focus or the highlighted set, and of the two kinds inside it. */
export const edgeLevels = { dim: 0.14, parent: 0.55, impact: 1 } as const;

/**
 * The strongest edges, at most `limit`. Impact edges come before folder edges; within a kind the edges between
 * the larger nodes come first. The original order is kept for equal strength, so the result is stable.
 */
export function strongestEdges(graph: Pick<Graph3d, 'nodes'>, edges: readonly Graph3dEdge[], limit: number): Graph3dEdge[] {
  if (edges.length <= limit) return [...edges];
  const size = new Map(graph.nodes.map((node) => [node.id, node.size]));
  const strength = (edge: Graph3dEdge) => (edge.kind === 'impact' ? 100 : 0) + (size.get(edge.from) ?? 0) + (size.get(edge.to) ?? 0);
  return edges
    .map((edge, order) => ({ edge, order, weight: strength(edge) }))
    .sort((left, right) => right.weight - left.weight || left.order - right.order)
    .slice(0, limit)
    .sort((left, right) => left.order - right.order)
    .map(({ edge }) => edge);
}

/** Brightness of one edge: bright when it is inside the focus and touches the highlighted set, dim otherwise. */
export const edgeLevel = (kind: Graph3dEdge['kind'], near: boolean): number => (near ? edgeLevels[kind] : edgeLevels.dim);

/** Writes the two vertex colours of every edge; returns the number of floats written. */
export function writeEdgeColors(target: Float32Array, edges: readonly Graph3dEdge[], near: (edge: Graph3dEdge) => boolean): number {
  const paint = new Color();
  edges.forEach((edge, index) => {
    paint.set(edgeColors[edge.kind]).multiplyScalar(edgeLevel(edge.kind, near(edge)));
    for (const vertex of [0, 1]) target.set([paint.r, paint.g, paint.b], (index * 2 + vertex) * 3);
  });
  return edges.length * 6;
}

/**
 * Writes the two vertices of every edge from the current node positions. `progress` runs from 0 to 1 per edge and
 * draws the edge growing out of its first node. Edges with a missing end collapse to a point.
 */
export function writeEdgePositions(
  target: Float32Array,
  ends: ReadonlyArray<readonly [number, number]>,
  positions: Float32Array,
  progress: (edge: number) => number,
): void {
  ends.forEach(([from, to], index) => {
    const at = index * 6;
    if (from < 0 || to < 0) return void target.fill(0, at, at + 6);
    const t = progress(index);
    for (let axis = 0; axis < 3; axis += 1) {
      const a = positions[from * 3 + axis];
      target[at + axis] = a;
      target[at + 3 + axis] = a + (positions[to * 3 + axis] - a) * t;
    }
  });
}
