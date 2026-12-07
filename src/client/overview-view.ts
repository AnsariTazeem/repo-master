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
