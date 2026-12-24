import type { Graph3dNode } from './graph-3d.ts';
import { placeRefinedLabel, type ScreenRect } from './map-refined-frame.ts';

export type LabelLevel = 0 | 1 | 2;

/** Thresholds differ on the way out, so tiny trackpad movements won't flicker
 * between densities. Zoom is relative to this layout's fitted overview. */
export function labelLevel(ratio: number, previous: LabelLevel): LabelLevel {
  if (!Number.isFinite(ratio) || ratio <= 0) return 0;
  if (ratio >= (previous === 2 ? 2.05 : 2.25)) return 2;
  if (ratio >= (previous > 0 ? 1.30 : 1.50)) return 1;
  return 0;
}

export function detailBudget(width: number, height: number, level: LabelLevel): number {
  if (!level || width < 120 || height < 80) return 0;
  const rows = Math.max(1, Math.min(8, Math.floor(width * height / 42000)));
  return level === 1 ? Math.max(1, Math.ceil(rows * 0.65)) : Math.min(12, rows + 3);
}

/** Stable across orbit and input order. PR status changes only the order in
 * which we try extra captions; selected files and folder landmarks are placed
 * separately before these candidates. */
export function detailCandidates(nodes: readonly Graph3dNode[], prioritizeChanges = false): Graph3dNode[] {
  const folders: Graph3dNode[] = [], marked: Graph3dNode[] = [], context: Graph3dNode[] = [];
  for (const n of nodes) {
    if (!n.path) continue;
    (n.kind === 'directory' ? folders : n.status === 'other' ? context : marked).push(n);
  }
  const byPath = (a: Graph3dNode, b: Graph3dNode) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0;
  // A round-robin across folders keeps distinct areas of the viewport in play.
  const distribute = (list: Graph3dNode[]) => {
    const groups = new Map<number, Graph3dNode[]>();
    for (const n of list.sort(byPath)) {
      const group = groups.get(n.cluster);
      if (group) group.push(n); else groups.set(n.cluster, [n]);
    }
    const result: Graph3dNode[] = [];
    let active = [...groups.values()];
    for (let i = 0; active.length; i++) {
      const next: Graph3dNode[][] = [];
      for (const group of active) { result.push(group[i]); if (i + 1 < group.length) next.push(group); }
      active = next;
    }
    return result;
  };
  const interleave = (...groups: Graph3dNode[][]): Graph3dNode[] => {
    const result: Graph3dNode[] = [];
    const length = Math.max(...groups.map(group => group.length));
    for (let i = 0; i < length; i++) for (const group of groups) if (group[i]) result.push(group[i]);
    return result;
  };
  if (prioritizeChanges) {
    // Give both the actual edit and its possible dependents a chance in a
    // small viewport; an offscreen or occluded candidate consumes no slot.
    const edits = distribute(marked.filter(n => n.status !== 'impacted'));
    const dependents = distribute(marked.filter(n => n.status === 'impacted'));
    return [...interleave(edits, dependents), ...interleave(distribute(folders), distribute(context))];
  }
  return interleave(distribute(marked), distribute(folders), distribute(context));
}

export interface DetailPlacement { node: Graph3dNode; rect: ScreenRect; slot: number }
export interface LabelPoint { x: number; y: number; radius: number }
/** Only genuine, visible anchors may receive passive captions. Coordinates can
 * differ in 2D/3D, but IDs, names and relations are never reconstructed here. */
export function placeDetailLabels(
  candidates: readonly Graph3dNode[],
  viewport: {width: number; height: number},
  limit: number,
  occupied: readonly ScreenRect[],
  omit: ReadonlySet<string>,
  showFolders: boolean,
  project: (node: Graph3dNode) => LabelPoint | undefined,
  measure: (node: Graph3dNode) => {width: number; height: number},
  previousSlot: (node: Graph3dNode) => number | undefined,
): DetailPlacement[] {
  const labels: DetailPlacement[] = [], used = [...occupied];
  for (const node of candidates) {
    if (labels.length >= limit) break;
    if (omit.has(node.id) || (!showFolders && node.kind === 'directory')) continue;
    const p = project(node);
    if (!p || p.x < 0 || p.x > viewport.width || p.y < 0 || p.y > viewport.height) continue;
    const {width, height} = measure(node);
    const placement = placeRefinedLabel(p.x,p.y,width,height,viewport,used,previousSlot(node) ?? 0,p.radius);
    if (!placement) continue;
    labels.push({node, ...placement});
    used.push(placement.rect);
  }
  return labels;
}
