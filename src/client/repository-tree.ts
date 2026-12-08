import type { ChangedPath } from '../server/git/landed-changes.ts';

export type StatusCounts = Partial<Record<ChangedPath['status'], number>>;

const statusOrder = ['A', 'M', 'D', 'T'] as const;
const statusNames = { A: 'added', D: 'deleted', M: 'modified', T: 'type changed' } as const;

/** Changed files inside a directory (`''` is the whole repository), counted by status. */
export function countChanges(files: readonly ChangedPath[], directory: string): StatusCounts {
  const prefix = directory ? `${directory}/` : '';
  const counts: StatusCounts = {};
  for (const file of files) {
    if (prefix && !file.path.startsWith(prefix)) continue;
    counts[file.status] = (counts[file.status] ?? 0) + 1;
  }
  return counts;
}

export const totalChanges = (counts: StatusCounts) => statusOrder.reduce((sum, status) => sum + (counts[status] ?? 0), 0);

/** Short marker such as `M 2 · A 1`. */
export const changeMarker = (counts: StatusCounts) =>
  statusOrder.filter((status) => counts[status]).map((status) => `${status} ${counts[status]}`).join(' · ');

/** Spoken form such as `2 modified, 1 added`. */
export const changeDescription = (counts: StatusCounts) =>
  statusOrder.filter((status) => counts[status]).map((status) => `${counts[status]} ${statusNames[status]}`).join(', ');

/** Relative block size from 1 to 5, growing with the square root of the file count. */
export function blockWeight(fileCount: number, largest: number): number {
  if (largest <= 0 || fileCount <= 0) return 1;
  return Math.round((1 + 4 * Math.sqrt(Math.min(fileCount, largest) / largest)) * 100) / 100;
}

export interface Crumb {
  label: string;
  path: string;
}

/** Root plus one crumb per directory on the way to `path`. */
export function breadcrumbs(rootLabel: string, path: string): Crumb[] {
  const crumbs: Crumb[] = [{ label: rootLabel, path: '' }];
  const segments = path ? path.split('/') : [];
  segments.forEach((segment, index) => crumbs.push({ label: segment, path: segments.slice(0, index + 1).join('/') }));
  return crumbs;
}

export const formatBytes = (bytes: number) =>
  bytes < 1024 ? `${bytes} B` : bytes < 1024 * 1024 ? `${(bytes / 1024).toFixed(1)} KB` : `${(bytes / 1024 / 1024).toFixed(1)} MB`;
