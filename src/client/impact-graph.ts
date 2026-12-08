import type { ImpactDependent, ImpactFinding, ImpactNodeRef, ImpactStep } from '../server/analysis/impact/report.ts';

export const impactGraphLayout = { rowHeight: 68, padding: 16, labelX: 34, characterWidth: 7.4 } as const;

export type ImpactNodeRole = 'changed' | 'dependent' | 'via';

export interface ImpactGraphNode {
  id: string;
  role: ImpactNodeRole;
  label: string;
  path: string;
  row: number;
}

export interface ImpactGraphEdge {
  /** Position in the evidenced path, starting at the dependent. */
  index: number;
  kind: ImpactStep['kind'];
  fromRow: number;
  toRow: number;
}

export interface ImpactPathGraph {
  nodes: ImpactGraphNode[];
  edges: ImpactGraphEdge[];
  width: number;
  height: number;
}

/** Selection inside one impact report: a changed endpoint, optionally one of its dependents and one path edge. */
export interface ImpactSelection {
  endpoint: string;
  dependent?: string;
  edge?: number;
}

export const roleLabels: Record<ImpactNodeRole, string> = {
  changed: 'Direct change',
  dependent: 'Possible effect',
  via: 'On the path',
};

/** Lays the evidenced path out top to bottom: the dependent first, each node depending on the one below, the changed endpoint last. */
export function layoutImpactPath(changed: ImpactNodeRef, dependent?: Pick<ImpactDependent, 'node' | 'path'>): ImpactPathGraph {
  const { rowHeight, padding, labelX, characterWidth } = impactGraphLayout;
  const chain: Array<{ ref: ImpactNodeRef; role: ImpactNodeRole }> = [];
  if (dependent) {
    chain.push({ ref: dependent.node, role: 'dependent' });
    for (const step of dependent.path.slice(0, -1)) chain.push({ ref: step.to, role: 'via' });
  }
  chain.push({ ref: changed, role: 'changed' });

  const nodes = chain.map(({ ref, role }, row) => ({ id: ref.id, role, label: ref.name, path: ref.path, row }));
  const edges = (dependent?.path ?? []).map((step, index) => ({ index, kind: step.kind, fromRow: index, toRow: index + 1 }));
  const widest = Math.max(...nodes.map((node) => node.label.length));
  return {
    nodes,
    edges,
    width: Math.max(260, padding * 2 + labelX + widest * characterWidth + 120),
    height: padding * 2 + (nodes.length - 1) * rowHeight + 28,
  };
}

export const impactRowY = (row: number) => impactGraphLayout.padding + 14 + row * impactGraphLayout.rowHeight;

export const spanLabel = (step: Pick<ImpactStep, 'path' | 'span'>) => `${step.path}:${step.span.startLine}:${step.span.startColumn}`;

/** Lines to read for an edge's source span: the span plus a little context, within the source endpoint's limit. */
export function sourceWindow(span: Pick<ImpactStep['span'], 'startLine' | 'endLine'>, context = 2, limit = 40) {
  const start = Math.max(1, span.startLine - context);
  return { start, end: Math.min(span.endLine + context, start + limit - 1) };
}

export function findDependent(finding: ImpactFinding | undefined, id: string | undefined) {
  return finding && id ? finding.dependents.find((dependent) => dependent.node.id === id) : undefined;
}

/** Keeps a selection only while the report still holds its endpoint, dependent and edge. */
export function resolveImpactSelection(
  selection: ImpactSelection | undefined,
  findings: readonly ImpactFinding[] | undefined,
): { finding: ImpactFinding; dependent?: ImpactDependent; step?: ImpactStep } | undefined {
  const finding = findings?.find((candidate) => candidate.changed.id === selection?.endpoint);
  if (!selection || !finding) return undefined;
  const dependent = findDependent(finding, selection.dependent);
  const step = dependent && selection.edge !== undefined ? dependent.path[selection.edge] : undefined;
  return { finding, dependent, step };
}
