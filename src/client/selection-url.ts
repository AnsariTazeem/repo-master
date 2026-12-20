import type { Selection } from './store.ts';

/** The selection a page address carries; invalid values are dropped. */
export function readSelection(search: string): Selection {
  const params = new URLSearchParams(search);
  const merge = params.get('merge');
  const parsedMerge = merge && /^[1-9]\d*$/.test(merge) ? Number(merge) : undefined;
  const report = params.get('report');
  const number = Number.isSafeInteger(parsedMerge) ? parsedMerge : undefined;
  return {
    ...(number && (report === 'impact' || report === 'overview' || report === 'diff') ? { report } : {}),
    repository: params.get('repository') || undefined,
    merge: number,
    path: number ? params.get('path') || undefined : undefined,
  };
}

/** The query string (with its leading `?`) for a selection, or an empty string. */
export function selectionSearch(selection: Selection): string {
  const params = new URLSearchParams();
  if (selection.repository) params.set('repository', selection.repository);
  if (selection.merge) params.set('merge', String(selection.merge));
  if (selection.merge && selection.report) params.set('report', selection.report);
  if (selection.merge && selection.path) params.set('path', selection.path);
  const query = params.toString();
  return query ? `?${query}` : '';
}

export const sameSelection = (a: Selection, b: Selection) => selectionSearch(a) === selectionSearch(b);
