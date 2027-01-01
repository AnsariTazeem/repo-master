import type { ImpactFinding, ImpactReport, OverviewReport, OverviewSymbol } from './api.ts';
import { isPinnedRevision } from './impact-proof.ts';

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

const plain = (count: number, word: string) => `${count} ${word}${count === 1 ? '' : 's'}`;

const list = (items: readonly string[]) =>
  items.length < 3 ? items.join(' and ') : `${items.slice(0, -1).join(', ')} and ${items[items.length - 1]}`;

/** One plain-language paragraph about what landed, built only from the report's own numbers. */
export function overviewSummary(report: {
  changedFiles: number;
  additions?: number;
  deletions?: number;
  languages: readonly string[];
  groups: readonly { label: string; count: number }[];
  symbols: readonly { symbols: readonly unknown[] }[];
}, submitted = false): string {
  const subject = submitted ? 'The submitted patch' : 'This merge';
  if (report.changedFiles === 0) return `${subject} changed no files.`;
  const kinds = report.groups.filter((group) => group.count > 0).map((group) => `${group.count} ${group.label.toLowerCase()}`);
  const first = `${subject} changed ${plain(report.changedFiles, 'file')}${kinds.length > 1 ? `: ${list(kinds)}` : ''}.`;
  const sentences = [first];
  if (report.additions !== undefined && report.deletions !== undefined) {
    sentences.push(`It adds ${plain(report.additions, 'line')} and removes ${plain(report.deletions, 'line')}.`);
  }
  if (report.languages.length) sentences.push(`Languages touched: ${list(report.languages)}.`);
  const symbols = report.symbols.reduce((total, entry) => total + entry.symbols.length, 0);
  if (symbols > 0) sentences.push(`${plain(symbols, 'symbol')} changed in the indexed source.`);
  return sentences.join(' ');
}


type ComparisonScope = Pick<OverviewReport, 'repository' | 'merge' | 'comparison'>;
type ImpactTarget = Pick<ImpactFinding, 'traversal'> & {
  changed: Pick<ImpactFinding['changed'], 'id' | 'path' | 'name' | 'kind' | 'side' | 'scope' | 'effect'>;
};
type OverviewTargets = ComparisonScope & Pick<OverviewReport, 'symbols'>;
type ImpactTargets = ComparisonScope & Pick<ImpactReport, 'depth'> & { findings: readonly ImpactTarget[] };

const sameComparison = (left: ComparisonScope, right: ComparisonScope) =>
  left.repository === right.repository && left.merge === right.merge
  && left.comparison.before === right.comparison.before && left.comparison.landed === right.comparison.landed;

/** Only symbols with an unambiguous direct endpoint in the current base Impact report can be opened. */
export function overviewImpactSymbols(scope: ComparisonScope | undefined, overview: OverviewTargets | undefined, impact: ImpactTargets | undefined): ReadonlySet<OverviewSymbol> {
  const symbols = new Set<OverviewSymbol>();
  if (!scope || !overview || !impact || impact.depth.endpoint !== undefined
    || !isPinnedRevision(scope.comparison.before) || !isPinnedRevision(scope.comparison.landed)
    || !sameComparison(scope, overview) || !sameComparison(scope, impact)) return symbols;

  const byId = new Map<string, ImpactTarget | null>();
  for (const finding of impact.findings) {
    const id = finding.changed.id;
    // The existing Impact selection resolves by endpoint id, so ambiguous ids are never actionable.
    byId.set(id, byId.has(id) ? null : finding);
  }
  for (const entry of overview.symbols) {
    for (const symbol of entry.symbols) {
      const finding = byId.get(symbol.id);
      if (!finding || finding.traversal !== 'indexed') continue;
      const changed = finding.changed;
      if (changed.scope === 'symbol' && changed.effect === 'direct' && changed.path === entry.path
        && changed.name === symbol.name && changed.kind === symbol.kind
        && changed.side === (symbol.side === 'removed' ? 'before' : 'after')) symbols.add(symbol);
    }
  }
  return symbols;
}
