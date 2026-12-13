import type { ImpactFinding, ImpactReport, ImpactStep } from '../server/analysis/impact/report.ts';

export type DistanceId = 'direct' | 'one' | 'two' | 'further';

export interface ImpactItem {
  /** Node id of the changed endpoint this item hangs from. */
  endpoint: string;
  /** Node id of the dependent; absent for a direct change. */
  dependent?: string;
  name: string;
  path: string;
  /** Why the code is listed: a changed symbol, or how it reaches the change. */
  reason: string;
  hops: number;
}

export interface DistanceGroup {
  id: DistanceId;
  label: string;
  items: ImpactItem[];
}

export type RiskLevel = 'low' | 'medium' | 'high';

export interface ImpactRisk {
  level: RiskLevel;
  drivers: string[];
}

const labels: Record<DistanceId, string> = { direct: 'Direct changes', one: 'One hop', two: 'Two hops', further: 'Three or more hops' };
const testPath = /(^|\/)(tests?|__tests__|specs?|e2e)\/|\.(test|spec)\.[^./]+$|_test\.[^./]+$|(^|\/)test_[^/]+\.py$/;

export const isTestPath = (path: string) => testPath.test(path);

const verbs: Record<ImpactStep['kind'], string> = {
  calls: 'Calls',
  imports: 'Imports',
  renders: 'Renders',
  reexports: 'Re-exports',
  'lazy-imports': 'Lazily imports',
  references: 'References',
  requires: 'Requires',
  'asset-urls': 'Loads',
  'css-imports': 'Imports style',
  'css-urls': 'Uses',
  'html-scripts': 'Loads script',
  'html-styles': 'Loads style',
  'html-assets': 'Loads',
  'html-links': 'Links to',
};

/** The reason a dependent is affected: tests exercise, otherwise the first relationship on its evidenced path. */
export function reasonFor(path: string, steps: readonly Pick<ImpactStep, 'kind' | 'to'>[]): string {
  const first = steps[0];
  if (!first) return 'Depends on the change';
  if (isTestPath(path)) return `Tests ${first.to.name}`;
  return `${verbs[first.kind]} ${first.to.name}`;
}

/** Changed endpoints first, then dependents by distance from the change. Empty groups are left out. */
export function groupByDistance(findings: readonly ImpactFinding[]): DistanceGroup[] {
  const groups: Record<DistanceId, ImpactItem[]> = { direct: [], one: [], two: [], further: [] };
  for (const finding of findings) {
    groups.direct.push({
      endpoint: finding.changed.id,
      name: finding.changed.name,
      path: finding.changed.path,
      reason: finding.changed.scope === 'symbol' ? `Edited ${finding.changed.kind}` : 'Edited file',
      hops: 0,
    });
    for (const dependent of finding.dependents) {
      const id: DistanceId = dependent.hops <= 1 ? 'one' : dependent.hops === 2 ? 'two' : 'further';
      groups[id].push({
        endpoint: finding.changed.id,
        dependent: dependent.node.id,
        name: dependent.node.name,
        path: dependent.node.path,
        reason: reasonFor(dependent.node.path, dependent.path),
        hops: dependent.hops,
      });
    }
  }
  return (Object.keys(groups) as DistanceId[]).filter((id) => groups[id].length > 0).map((id) => ({ id, label: labels[id], items: groups[id] }));
}

const unique = <T,>(items: Iterable<T>) => [...new Set(items)];

/** A level from how much depends on the change, with the numbers that drove it. */
export function assessRisk(report: Pick<ImpactReport, 'findings' | 'coverage'>): ImpactRisk {
  const dependents = report.findings.flatMap((finding) => finding.dependents);
  const files = unique(dependents.map((dependent) => dependent.node.path));
  const direct = unique(dependents.filter((dependent) => dependent.hops <= 1).map((dependent) => dependent.node.path));
  const folders = unique(files.map((path) => path.split('/')[0]));
  const drivers: string[] = [];
  const count = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`;
  if (files.length === 0) drivers.push('No dependent files found in the indexed source');
  else {
    drivers.push(`${count(files.length, 'dependent file')}, ${direct.length} within one hop`);
    if (folders.length > 1) drivers.push(`Spread across ${count(folders.length, 'top-level folder')}`);
  }
  const unindexed = report.findings.filter((finding) => finding.traversal === 'unavailable').length;
  if (unindexed > 0) drivers.push(`${count(unindexed, 'change')} could not be traced`);
  if (report.coverage.limits.length > 0) drivers.push('Coverage is partial, so more files may depend on the change');
  const level: RiskLevel = direct.length >= 10 || files.length >= 25 || folders.length >= 4 ? 'high' : direct.length >= 3 || files.length >= 6 ? 'medium' : 'low';
  return { level, drivers };
}
