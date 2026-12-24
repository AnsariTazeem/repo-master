import type { Graph3d, Graph3dEdge } from './graph-3d.ts';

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
