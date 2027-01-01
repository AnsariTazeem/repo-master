import type { TreeEntry } from '../server/git/tree.ts';

/** Rows of a list to render for the scroll position: the visible ones plus a few above and below. */
export function visibleRange(scrollTop: number, viewportHeight: number, rowHeight: number, total: number, overscan = 8) {
  if (total <= 0 || rowHeight <= 0) return { start: 0, end: 0 };
  const first = Math.floor(Math.max(0, scrollTop) / rowHeight);
  const count = Math.ceil(Math.max(0, viewportHeight) / rowHeight);
  return { start: Math.max(0, first - overscan), end: Math.min(total, first + count + overscan) };
}

/** One folder level read so far: its entries and the last page's remaining direct entries. */
export interface LoadedLevel {
  entries: readonly TreeEntry[];
  omitted: number;
  nextOffset?: number;
}

export type TreeRow =
  | { kind: 'entry'; entry: TreeEntry; depth: number; expanded: boolean }
  | { kind: 'loading'; directory: string; depth: number }
  | { kind: 'more'; directory: string; depth: number; offset: number; omitted: number };

/**
 * The rows of a folder tree in display order. Opened folders show their loaded entries, a loading row while the first
 * page is read, and a row to load the next page while entries remain.
 */
export function flattenTree(levels: ReadonlyMap<string, LoadedLevel>, open: ReadonlySet<string>, directory = '', depth = 0, rows: TreeRow[] = []): TreeRow[] {
  const level = levels.get(directory);
  if (!level) {
    rows.push({ kind: 'loading', directory, depth });
    return rows;
  }
  for (const entry of level.entries) {
    const expanded = entry.kind === 'directory' && open.has(entry.path);
    rows.push({ kind: 'entry', entry, depth, expanded });
    if (expanded) flattenTree(levels, open, entry.path, depth + 1, rows);
  }
  if (level.nextOffset !== undefined) rows.push({ kind: 'more', directory, depth, offset: level.nextOffset, omitted: level.omitted });
  return rows;
}
