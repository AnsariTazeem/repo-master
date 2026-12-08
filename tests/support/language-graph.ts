import { buildGraph } from '../../src/server/indexing/build-graph.ts';
import { loadAdapters } from '../../src/server/indexing/languages/index.ts';
import type { GraphFacts, GraphNode } from '../../src/server/indexing/types.ts';

/** Indexes in-memory files, loading the grammars they need first. */
export async function graphOf(files: Record<string, string>, extraPaths: string[] = []): Promise<GraphFacts> {
  const paths = Object.keys(files);
  const failures = await loadAdapters(paths);
  if (failures.length) throw new Error(failures.map((failure) => `${failure.language}: ${failure.reason}`).join('; '));
  return buildGraph(paths.map((path) => ({ path, text: files[path] })), [...paths, ...extraPaths]);
}

const label = (id: string) => id.replace(/^(symbol|file):/, '');

/** Edges as `kind source -> target` strings, sorted. */
export const edgeList = (facts: GraphFacts) => facts.edges.map((edge) => `${edge.kind} ${label(edge.source)} -> ${label(edge.target)}`).sort();

export const symbolsOf = (facts: GraphFacts, path: string): GraphNode[] => facts.nodes.filter((node) => node.path === path && node.kind !== 'file');

/** Text covered by a node's span. */
export const spanText = (node: GraphNode, text: string) => text.slice(node.span!.startOffset, node.span!.endOffset);
