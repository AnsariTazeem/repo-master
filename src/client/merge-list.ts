import type { MergeRecord } from './api.ts';

export const mergeRowHeight = 76;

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

/** Numbers of visible rows whose landed file count is not cached or supplied by the selected report. */
export function mergesNeedingCounts(rows: readonly MergeRecord[], start: number, end: number, known: ReadonlyMap<number, number>, selected?: number, selectedCount?: number) {
  return rows
    .slice(start, end)
    .filter((merge) => countable(merge) && !known.has(merge.number) && (merge.number !== selected || selectedCount === undefined))
    .map((merge) => merge.number);
}
