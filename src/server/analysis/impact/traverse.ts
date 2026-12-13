import type { EdgeKind, GraphEdge, GraphNode, GraphStore, SnapshotKey } from '../../indexing/index.ts';

/** Relations followed from a dependency back to the code that depends on it. */
export const impactEdgeKinds: EdgeKind[] = [
  'calls', 'renders', 'references', 'imports', 'requires', 'asset-urls', 'css-imports', 'css-urls', 'html-scripts', 'html-styles', 'html-assets', 'html-links',
];

export const impactDefaults = { depth: 2, maxDepth: 5, fanOut: 25, nodes: 100 } as const;

export interface ImpactGraph {
  node(id: string): GraphNode | undefined;
  /** Edges of the given kinds that end at `target`, limited, with the unlimited match count. */
  incoming(target: string, kinds: EdgeKind[], limit: number): { edges: GraphEdge[]; total: number };
}

export const snapshotImpactGraph = (graph: GraphStore, key: SnapshotKey): ImpactGraph => ({
  node: (id) => graph.readNode(key, id),
  incoming: (target, kinds, limit) => graph.readIncoming(key, target, { kinds, limit }),
});

export interface TraversalBudgets {
  /** Reverse hops from the changed seed; one hop is one evidenced edge. */
  depth: number;
  /** Most incoming edges read for one node. */
  fanOut: number;
  /** Most dependents kept for one seed. */
  nodes: number;
}

export interface Dependent {
  node: GraphNode;
  hops: number;
  /** Edges from the dependent down to the changed seed, in dependency order. */
  path: GraphEdge[];
}

export interface HiddenCounts {
  /** Incoming edges not read because a node had more than the fan-out budget. */
  fanOut: number;
  /** Dependents found but left out by the node budget. */
  nodes: number;
  /** Dependents one hop past the requested depth. */
  depth: number;
}

export interface Traversal {
  seed: string;
  budgets: TraversalBudgets;
  dependents: Dependent[];
  hidden: HiddenCounts;
}

const clampInt = (value: number, low: number, high: number) => Math.min(high, Math.max(low, Math.trunc(value)));

export function normalizeBudgets(budgets: Partial<TraversalBudgets> = {}): TraversalBudgets {
  const pick = (value: number | undefined, fallback: number, high: number) =>
    clampInt(Number.isFinite(value) ? (value as number) : fallback, 1, high);
  return {
    depth: pick(budgets.depth, impactDefaults.depth, impactDefaults.maxDepth),
    fanOut: pick(budgets.fanOut, impactDefaults.fanOut, 200),
    nodes: pick(budgets.nodes, impactDefaults.nodes, 500),
  };
}

/**
 * Walks `calls`, `renders` and `imports` edges backwards from `seed` with a breadth-first search, so every
 * dependent is reached by a shortest evidenced path. Visited nodes stop cycles; budgets bound the rest.
 */
export function traverseDependents(graph: ImpactGraph, seed: string, requested?: Partial<TraversalBudgets>): Traversal {
  const budgets = normalizeBudgets(requested);
  const via = new Map<string, GraphEdge>();
  const visited = new Set([seed]);
  const hops = new Map([[seed, 0]]);
  const dependents: Dependent[] = [];
  const hidden: HiddenCounts = { fanOut: 0, nodes: 0, depth: 0 };
  const skipped = new Set<string>();
  const beyond = new Set<string>();

  const pathTo = (id: string) => {
    const path: GraphEdge[] = [];
    for (let current = id; current !== seed; ) {
      const edge = via.get(current)!;
      path.push(edge);
      current = edge.target;
    }
    return path;
  };

  let frontier = [seed];
  for (let hop = 0; hop < budgets.depth + 1 && frontier.length > 0; hop += 1) {
    const next: string[] = [];
    const atLimit = hop === budgets.depth;
    for (const id of frontier) {
      const { edges, total } = graph.incoming(id, impactEdgeKinds, budgets.fanOut);
      hidden.fanOut += Math.max(0, total - edges.length);
      for (const edge of edges) {
        if (visited.has(edge.source)) continue;
        if (atLimit) {
          beyond.add(edge.source);
          continue;
        }
        const node = graph.node(edge.source);
        if (!node) continue;
        if (dependents.length >= budgets.nodes) {
          skipped.add(edge.source);
          continue;
        }
        visited.add(edge.source);
        via.set(edge.source, edge);
        hops.set(edge.source, hop + 1);
        dependents.push({ node, hops: hop + 1, path: pathTo(edge.source) });
        next.push(edge.source);
      }
    }
    frontier = next;
  }
  hidden.nodes = skipped.size;
  hidden.depth = [...beyond].filter((id) => !visited.has(id)).length;
  return { seed, budgets, dependents, hidden };
}
