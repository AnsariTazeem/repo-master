/** Budgets that keep a wide merge readable; everything cut here stays reachable through an expand control or Diff. */
export const overviewBudget = {
  /** Files listed in a group before the expand control. */
  groupFiles: 8,
  /** Changed symbols listed per source file before the expand control. */
  fileSymbols: 6,
  /** Files across all groups that may be listed in open groups on first view. */
  openFiles: 24,
};

/** The first `limit` items, or all of them once expanded, with the number left out. */
export function visibleItems<T>(items: readonly T[], limit: number, expanded: boolean): { shown: T[]; hidden: number } {
  if (expanded || items.length <= limit) return { shown: [...items], hidden: 0 };
  return { shown: items.slice(0, limit), hidden: items.length - limit };
}

/** Groups listed open on first view, in reading order: a group opens while it fits the per-group and total budgets. */
export function initiallyOpenGroups(groups: readonly { id: string; count: number }[]): Set<string> {
  const open = new Set<string>();
  let listed = 0;
  for (const group of groups) {
    if (group.count > overviewBudget.groupFiles || listed + group.count > overviewBudget.openFiles) continue;
    open.add(group.id);
    listed += group.count;
  }
  return open;
}

export interface OverviewStat {
  label: string;
  value: string;
  tone?: 'add' | 'remove';
  /** The value opens the Diff tab. */
  action?: boolean;
}

const dateFormat = new Intl.DateTimeFormat('en-US', { dateStyle: 'medium', timeZone: 'UTC' });

/** The compact stat row of the Overview: only values the report actually carries. */
export function overviewStats(report: {
  author?: string;
  mergedAt?: string;
  changedFiles: number;
  additions?: number;
  deletions?: number;
  languages: readonly string[];
}): OverviewStat[] {
  const stats: OverviewStat[] = [];
  if (report.author) stats.push({ label: 'Author', value: report.author });
  if (report.mergedAt && !Number.isNaN(Date.parse(report.mergedAt))) {
    stats.push({ label: 'Merged', value: dateFormat.format(new Date(report.mergedAt)) });
  }
  stats.push({ label: 'Files', value: String(report.changedFiles), action: true });
  if (report.additions !== undefined) stats.push({ label: 'Additions', value: `+${report.additions}`, tone: 'add' });
  if (report.deletions !== undefined) stats.push({ label: 'Deletions', value: `−${report.deletions}`, tone: 'remove' });
  if (report.languages.length) stats.push({ label: 'Languages', value: report.languages.join(', ') });
  return stats;
}
