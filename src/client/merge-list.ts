import type { MergeRecord } from './api.ts';

export const mergeRowHeight = 88;

/** Rows to render for a scrolled viewport, with a few extra rows on each side. */
export function visibleRange(scrollTop: number, viewport: number, count: number, rowHeight = mergeRowHeight, overscan = 6) {
  const first = Math.floor(Math.max(0, scrollTop) / rowHeight);
  const last = Math.ceil((Math.max(0, scrollTop) + viewport) / rowHeight);
  return { start: Math.max(0, first - overscan), end: Math.min(count, last + overscan) };
}

/** Scroll position that brings a row fully into view, or the current one when it already is. */
export function scrollTopForRow(index: number, scrollTop: number, viewport: number, rowHeight = mergeRowHeight) {
  const top = index * rowHeight;
  if (top < scrollTop) return top;
  if (top + rowHeight > scrollTop + viewport) return top + rowHeight - viewport;
  return scrollTop;
}

/** Adds incoming merges to the loaded ones, keeping one row per PR, newest first. */
export function mergeRows(loaded: readonly MergeRecord[], incoming: readonly MergeRecord[]): MergeRecord[] {
  const byNumber = new Map(loaded.map((merge) => [merge.number, merge]));
  for (const merge of incoming) byNumber.set(merge.number, merge);
  return [...byNumber.values()].sort(
    (a, b) => (b.mergedAt ?? '').localeCompare(a.mergedAt ?? '') || b.number - a.number,
  );
}

const countable = (merge: MergeRecord) => merge.status === undefined || merge.status === 'ready' || merge.status === 'partial';

/** Numbers of rows in the window whose landed file count is not known yet. */
export function mergesNeedingCounts(rows: readonly MergeRecord[], start: number, end: number, known: ReadonlyMap<number, number>) {
  return rows
    .slice(start, end)
    .filter((merge) => countable(merge) && !known.has(merge.number))
    .map((merge) => merge.number);
}

/** Horizontal position of the main line and of the merge nodes, in px from the left of the graph column. */
export const graphGeometry = { width: 40, mainX: 8, nodeX: 26, nodeRadius: 5, reach: 22 } as const;

export interface GraphRow {
  nodeX: number;
  nodeY: number;
  /** Where the main line starts and ends inside this row. */
  mainFrom: number;
  mainTo: number;
  /** Curve that leaves the main line above the node, passes through it and rejoins below. */
  branch: string;
}

/**
 * Layout for one merge row of the history graph. The main line runs through every row and stops
 * at the last loaded one unless more merges can still be loaded below it.
 */
export function graphRow(index: number, count: number, continues: boolean, rowHeight = mergeRowHeight): GraphRow {
  const { mainX, nodeX, reach } = graphGeometry;
  const nodeY = (rowHeight - 6) / 2;
  const top = nodeY - reach;
  const bottom = nodeY + reach;
  const bend = reach / 2;
  const branch =
    `M ${mainX} ${top} C ${mainX} ${top + bend}, ${nodeX} ${nodeY - bend}, ${nodeX} ${nodeY} ` +
    `C ${nodeX} ${nodeY + bend}, ${mainX} ${bottom - bend}, ${mainX} ${bottom}`;
  const last = index >= count - 1 && !continues;
  return { nodeX, nodeY, mainFrom: index === 0 ? top : 0, mainTo: last ? bottom : rowHeight, branch };
}
