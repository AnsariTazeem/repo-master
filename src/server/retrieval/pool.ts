import { commitPattern } from '../git/run-git.ts';
import { readSourceRange, maxSourceLines } from '../git/source-range.ts';
import type { GraphStore } from '../graph/graph-store.ts';
import type { GraphNode } from '../graph/types.ts';
import { baselineOrder, maxCandidates, terms } from './baseline.ts';

const maxNodes = 5000;

export interface EvidenceItem {
  id: string;
  name: string;
  kind: GraphNode['kind'];
  path: string;
  startLine: number;
  endLine: number;
  text: string;
}

export type EvidencePool =
  | { state: 'available'; items: EvidenceItem[] }
  | { state: 'unavailable'; reason: string };

/**
 * Builds the capped candidate pool for one question from the graph snapshot of a pinned revision.
 * Symbols are shortlisted by name and path, then their source is read from that same revision.
 */
export async function buildEvidencePool(options: {
  graph?: GraphStore;
  repository: string;
  repositoryPath?: string;
  revision: string;
  question: string;
}): Promise<EvidencePool> {
  const { graph, repository, repositoryPath, revision, question } = options;
  if (!commitPattern.test(revision)) return { state: 'unavailable', reason: 'The revision must be a full lowercase commit ID' };
  if (!graph || !graph.findSnapshot({ repository, commit: revision })) {
    return { state: 'unavailable', reason: 'This revision has not been indexed.' };
  }
  if (!repositoryPath) return { state: 'unavailable', reason: `No local Git data is available for ${repository}.` };

  const nodes = graph
    .readNodes({ repository, commit: revision }, { limit: maxNodes })
    .filter((node) => node.kind !== 'file' && node.span);
  const labels = nodes.map((node) => ({ id: node.id, text: `${node.name} ${node.path} ${terms(node.name).join(' ')}` }));
  const byId = new Map(nodes.map((node) => [node.id, node]));

  const items: EvidenceItem[] = [];
  for (const id of baselineOrder(labels, question)) {
    if (items.length === maxCandidates) break;
    const node = byId.get(id)!;
    const startLine = node.span!.startLine;
    const endLine = Math.min(node.span!.endLine, startLine + maxSourceLines - 1);
    const source = await readSourceRange(repositoryPath, revision, node.path, startLine, endLine);
    if (source.state !== 'ok') continue;
    items.push({
      id: node.id,
      name: node.name,
      kind: node.kind,
      path: node.path,
      startLine,
      endLine,
      text: source.lines.map((line) => line.text).join('\n'),
    });
  }
  return { state: 'available', items };
}
