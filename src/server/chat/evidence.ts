import { readFilePatch } from '../merges/index.ts';
import { readSourceRange } from '../git/index.ts';
import type { GraphNode, GraphStore } from '../indexing/index.ts';
import type { ImpactResult } from '../analysis/index.ts';
import type { SemanticSearch } from '../embeddings/index.ts';
import { buildRevisionPool, poolLimits, type SearchReport } from '../retrieval/index.ts';

/** Longest span, in lines, quoted for one piece of evidence. */
export const maxSpanLines = poolLimits.excerptLines;
const maxChangedFiles = 12;
const maxImpactItems = 40;

export type EvidenceRole = 'changed' | 'dependent' | 'changed-file' | 'match' | 'discovered';

export interface ChatEvidence {
  id: string;
  name: string;
  kind: GraphNode['kind'];
  path: string;
  startLine: number;
  endLine: number;
  text: string;
  /** Revision that holds the span. */
  revision: string;
  role: EvidenceRole;
  /** Set on items that lie on an impact path: the changed endpoint, and the dependent when there is one. */
  impact?: { endpoint: string; endpointName: string; dependent?: string; hops?: number };
}

export interface EvidenceScope {
  graph?: GraphStore;
  repository: string;
  repositoryPath?: string;
  revision: string;
  question: string;
  impact?: ImpactResult;
  before?: string;
  path?: string;
  semantic?: SemanticSearch;
  includeFileChunks?: boolean;
}

async function readItem(
  repositoryPath: string,
  revision: string,
  item: Omit<ChatEvidence, 'text' | 'endLine' | 'revision'> & { endLine: number },
): Promise<ChatEvidence | undefined> {
  const endLine = Math.min(item.endLine, item.startLine + maxSpanLines - 1);
  const source = await readSourceRange(repositoryPath, revision, item.path, item.startLine, endLine);
  if (source.state !== 'ok' || !source.lines.length) return undefined;
  return { ...item, revision, endLine: source.lines.at(-1)!.number, text: source.lines.map((line) => line.text).join('\n') };
}

/**
 * Gathers candidate evidence for one question: the symbols a merge changed and what depends on them
 * (the graph anchors), plus keyword matches from the pinned revision. Files may be limited to one path.
 */
export async function collectEvidence(scope: EvidenceScope): Promise<{ items: ChatEvidence[]; poolReason?: string; search?: SearchReport }> {
  const { graph, repository, repositoryPath, revision, question, impact, path, semantic, includeFileChunks } = scope;
  if (!repositoryPath) return { items: [], poolReason: `No local Git data is available for ${repository}.` };
  const items = new Map<string, ChatEvidence>();
  const add = (item: ChatEvidence | undefined) => {
    if (item && (!path || item.path === path) && !items.has(item.id)) items.set(item.id, item);
  };

  if (impact?.state === 'available' && graph) {
    let impactItems = 0;
    let changedFiles = 0;
    const nodeItem = async (id: string, commit: string, extra: Pick<ChatEvidence, 'role' | 'impact'>) => {
      const node = graph.findSnapshot({ repository, commit }) ? graph.readNode({ repository, commit }, id) : undefined;
      if (!node?.span || node.kind === 'file') return undefined;
      const item = await readItem(repositoryPath, commit, {
        id: node.id, name: node.name, kind: node.kind, path: node.path, startLine: node.span.startLine, endLine: node.span.endLine, ...extra,
      });
      if (item) impactItems += 1;
      return item;
    };

    for (const finding of impact.findings) {
      const commit = finding.changed.side === 'after' ? impact.comparison.landed : impact.comparison.before;
      const endpoint = { endpoint: finding.changed.id, endpointName: finding.changed.name };
      if (finding.changed.scope === 'symbol') {
        if (impactItems < maxImpactItems) add(await nodeItem(finding.changed.id, commit, { role: 'changed', impact: endpoint }));
      } else if (changedFiles < maxChangedFiles && finding.changed.status !== 'D' && (!path || finding.changed.path === path)) {
        changedFiles += 1;
        const patch = await readFilePatch(repositoryPath, impact.comparison.before, impact.comparison.landed, finding.changed.path);
        const hunk = patch.state === 'available' ? patch.hunks.find((candidate) => candidate.newLines > 0) : undefined;
        add(
          await readItem(repositoryPath, impact.comparison.landed, {
            id: finding.changed.id, name: finding.changed.name, kind: 'file', path: finding.changed.path,
            startLine: hunk?.newStart ?? 1, endLine: hunk ? hunk.newStart + hunk.newLines - 1 : maxSpanLines,
            role: 'changed-file', impact: endpoint,
          }),
        );
      }
      for (const dependent of finding.dependents) {
        if (impactItems >= maxImpactItems) break;
        const revisionOfPath = dependent.path[0]?.revision ?? commit;
        const useSite = dependent.path[0];
        if (dependent.node.kind === 'file' && useSite && finding.changed.scope === 'file') {
          const item = await readItem(repositoryPath, revisionOfPath, {
            id: dependent.node.id, name: dependent.node.name, kind: 'file', path: useSite.path,
            startLine: useSite.span.startLine, endLine: useSite.span.endLine,
            role: 'dependent', impact: { ...endpoint, dependent: dependent.node.id, hops: dependent.hops },
          });
          if (item) impactItems += 1;
          add(item);
          continue;
        }
        add(await nodeItem(dependent.node.id, revisionOfPath, { role: 'dependent', impact: { ...endpoint, dependent: dependent.node.id, hops: dependent.hops } }));
      }
    }
  }

  if (impact?.state === 'available') {
    let listed = 0;
    const covered = new Set(impact.findings.map((finding) => finding.changed.path));
    for (const section of impact.effects) {
      for (const file of section.files) {
        if (covered.has(file.path) || file.status === 'D' || (path && file.path !== path) || listed >= maxChangedFiles) continue;
        listed += 1;
        const patch = await readFilePatch(repositoryPath, impact.comparison.before, impact.comparison.landed, file.path);
        const hunk = patch.state === 'available' ? patch.hunks.find((candidate) => candidate.newLines > 0) : undefined;
        const id = `file:${file.path}`;
        add(
          await readItem(repositoryPath, impact.comparison.landed, {
            id, name: file.path.split('/').pop()!, kind: 'file', path: file.path,
            startLine: hunk?.newStart ?? 1, endLine: hunk ? hunk.newStart + hunk.newLines - 1 : maxSpanLines,
            role: 'changed-file', impact: { endpoint: id, endpointName: file.path.split('/').pop()! },
          }),
        );
      }
    }
  }

  const pool = await buildRevisionPool({ graph, repository, repositoryPath, revision, question, semantic, path, includeFileChunks });
  if (pool.state === 'available') {
    for (const item of pool.items) {
      add({ id: item.id, name: item.name ?? item.symbols[0], kind: item.nodeKind ?? 'function', path: item.path, startLine: item.startLine, endLine: item.endLine, text: item.text, revision, role: 'match' });
    }
  }
  return { items: [...items.values()], poolReason: pool.state === 'unavailable' ? pool.reason : undefined, search: pool.state === 'available' ? pool.search : undefined };
}
