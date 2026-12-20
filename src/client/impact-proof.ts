import type { ImpactDependent, ImpactFinding, ImpactReport, ImpactStep } from '../server/analysis/impact/report.ts';

type Edge = Pick<ImpactStep, 'kind' | 'basis' | 'to'>;
type Comparison = ImpactReport['comparison'];
export type PathProof = 'symbol' | 'file' | 'unverified';

const relationships: Record<ImpactStep['kind'], [label: string, verb: string]> = {
  calls: ['Call in source', 'Calls'],
  renders: ['Render in source', 'Renders'],
  imports: ['Import in source', 'Imports'],
  reexports: ['Re-export in source', 'Re-exports'],
  'lazy-imports': ['Lazy import in source', 'Lazily imports'],
  references: ['Reference in source', 'References'],
  requires: ['Require in source', 'Requires'],
  'asset-urls': ['Asset reference', 'References asset'],
  'css-imports': ['Stylesheet import', 'Imports style'],
  'css-urls': ['CSS resource reference', 'References'],
  'html-scripts': ['Script reference', 'References script'],
  'html-styles': ['Stylesheet reference', 'References stylesheet'],
  'html-assets': ['Asset reference', 'References asset'],
  'html-links': ['Page link', 'Links to'],
};

const hasKind = (kind: ImpactStep['kind']) => Object.hasOwn(relationships, kind);
const isFileEdge = (edge: Edge) => edge.basis === 'file' || edge.to.kind === 'file';
const pinnedCommit = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;
export const isPinnedRevision = (revision: string) => pinnedCommit.test(revision);

export function edgeProofLabel(edge: Edge) {
  if (!hasKind(edge.kind)) return 'Unverified reference';
  return isFileEdge(edge) ? 'File reference only' : relationships[edge.kind][0];
}

/** A fallback from a call expression to its containing module is not a call to that file. */
export function describeEdge(edge: Edge) {
  if (!hasKind(edge.kind)) return 'No resolved source relationship';
  if (isFileEdge(edge)) {
    const verb = edge.kind === 'calls' || edge.kind === 'renders' ? 'References' : relationships[edge.kind][1];
    return `${verb} ${edge.to.path} (file only)`;
  }
  return `${relationships[edge.kind][1]} ${edge.to.name}`;
}

/** A source-backed path must connect these endpoints, on one exact side of the comparison, through real use sites. */
export function proofForPath(finding: ImpactFinding, dependent: ImpactDependent, comparison: Comparison): PathProof {
  const path = dependent.path;
  const revision = finding.changed.side === 'before' ? comparison.before : comparison.landed;
  if (finding.traversal !== 'indexed' || !Array.isArray(path) || !path.length || path.length !== dependent.hops || !isPinnedRevision(revision)
    || path[0]?.from?.id !== dependent.node.id || path[0]?.from?.path !== dependent.node.path
    || path.at(-1)?.to?.id !== finding.changed.id || path.at(-1)?.to?.path !== finding.changed.path) return 'unverified';
  for (let i = 0; i < path.length; i++) {
    const edge = path[i];
    if (!edge || edge.revision !== revision || !edge.path || edge.path !== edge.from?.path || !edge.from?.id || !edge.to?.id || !edge.to?.path
      || !hasKind(edge.kind) || !['file', 'syntax', 'lazy-binding'].includes(edge.basis)
      || !edge.span || !Number.isSafeInteger(edge.span.startLine) || !Number.isSafeInteger(edge.span.endLine)
      || edge.span.startLine < 1 || edge.span.endLine < edge.span.startLine
      || (i > 0 && (path[i - 1].to.id !== edge.from.id || path[i - 1].to.path !== edge.from.path))) return 'unverified';
  }
  return path.some(isFileEdge) ? 'file' : 'symbol';
}
