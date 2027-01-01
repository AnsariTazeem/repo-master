import type { ChangedPath } from '../server/git/landed-changes.ts';
import { buildFileGraph } from './file-graph.ts';

export interface ExplorerRow {
  id: string;
  kind: 'directory' | 'file';
  path: string;
  label: string;
  /** Indent level below the repository root. */
  depth: number;
  status?: ChangedPath['status'];
}

/** Folder and file rows in tree order, taken from the file graph so the tree and the map agree. */
export function buildExplorerRows(repositoryName: string, files: readonly ChangedPath[]): ExplorerRow[] {
  const graph = buildFileGraph(repositoryName, files, Number.POSITIVE_INFINITY);
  const rows: ExplorerRow[] = [];
  for (const node of graph.nodes) {
    if (node.kind === 'root') continue;
    rows.push({
      id: node.id,
      kind: node.kind,
      path: node.path,
      label: node.label,
      depth: node.column - 1,
      status: node.status,
    });
  }
  return rows;
}

/** Keeps files whose path contains the query (case-insensitive) and the folders that hold them. */
export function filterExplorerRows(rows: readonly ExplorerRow[], query: string): ExplorerRow[] {
  const needle = query.trim().toLowerCase();
  if (!needle) return [...rows];
  const matches = new Set<ExplorerRow>();
  const ancestors = new Set<string>();
  for (const row of rows) {
    if (row.kind !== 'file') continue;
    const path = row.path;
    if (!path.toLowerCase().includes(needle)) continue;
    matches.add(row);
    // The displayed directory may be compressed, so retain every literal slash prefix.
    for (let slash = path.indexOf('/'); slash !== -1; slash = path.indexOf('/', slash + 1)) {
      ancestors.add(path.slice(0, slash));
    }
  }
  return rows.filter((row) => row.kind === 'file' ? matches.has(row) : row.kind === 'directory' && ancestors.has(row.path));
}

/** Matches a PR number (`123` or `#123`) or the start of a pinned revision. */
export function filterMerges<T extends { number: number; before: string; landed: string }>(
  merges: readonly T[],
  query: string,
): T[] {
  const needle = query.trim().toLowerCase().replace(/^#/, '');
  if (!needle) return [...merges];
  return merges.filter(
    (merge) =>
      String(merge.number).includes(needle) ||
      merge.before.toLowerCase().startsWith(needle) ||
      merge.landed.toLowerCase().startsWith(needle),
  );
}

/** Index of the tab to focus for an arrow, Home or End key, wrapping at the ends; undefined for other keys. */
export function nextTabIndex(key: string, index: number, count: number): number | undefined {
  if (count < 1) return undefined;
  if (key === 'ArrowRight' || key === 'ArrowDown') return (index + 1) % count;
  if (key === 'ArrowLeft' || key === 'ArrowUp') return (index - 1 + count) % count;
  if (key === 'Home') return 0;
  if (key === 'End') return count - 1;
  return undefined;
}
