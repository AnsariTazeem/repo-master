import type { ImpactReport } from './api.ts';
import { plural } from './format.ts';
import { proofForPath } from './impact-proof.ts';

interface Gap { detail: string; paths: string[] }

/** Summarize only source paths we can actually show; a dependency isn't a second change or a test result. */
export function describeImpactCoverage(report: ImpactReport, inventory?: readonly { path: string }[]) {
  const changedIds = new Set(report.findings.map(f => f.changed.id));
  const knownChanged = new Set(inventory?.map(file => file.path) ?? [
    ...report.findings.map(f => f.changed.path), ...report.effects.flatMap(effect => effect.files.map(f => f.path)),
  ]);
  const gaps = new Map<string, Set<string>>();
  const add = (detail: string, paths: readonly string[] = []) => {
    const known = gaps.get(detail) ?? new Set<string>();
    for (const path of paths) if (path) known.add(path);
    gaps.set(detail, known);
  };
  const scopedPaths = new Set<string>();
  for (const limit of report.coverage.limits) {
    if (limit.kind === 'dependents-checked') continue;
    add(limit.detail, limit.paths);
    if (limit.kind === 'out-of-scope') for (const path of limit.paths) scopedPaths.add(path);
  }

  const traced = report.findings.some(f => f.traversal === 'indexed');
  const endpoints = new Set(report.findings.map(f => f.changed.path));
  // Older reports may include direct change notes for a file without a corresponding dependency search.
  const missing = [...knownChanged].filter(path => !endpoints.has(path) && !scopedPaths.has(path));
  if (missing.length) add('Some changed files have no recorded dependency search.', missing);
  if (!inventory && report.summary.changedFiles > knownChanged.size) add('The report does not record dependency coverage for every changed file.');

  const evidenced = new Set<string>();
  let unverified = false;
  let alreadyChanged = false;
  const findings = report.findings.map(finding => {
    if (finding.traversal === 'unavailable' && !scopedPaths.has(finding.changed.path)) {
      add(finding.reason ?? 'No dependency search was available for this change.', [finding.changed.path]);
    }
    for (const reason of finding.hidden.reason) add(reason, [finding.changed.path]);
    const dependents = finding.dependents.filter(dependent => {
      if (finding.traversal !== 'indexed' || proofForPath(finding, dependent, report.comparison) === 'unverified') {
        unverified = true;
        add('A reported dependency has no complete source path at the selected revision.', [dependent.node.path]);
        return false;
      }
      // A file reference to a file in the patch isn't an additional dependent. An unchanged
      // symbol in that same file can still have its own evidenced dependency.
      if (changedIds.has(dependent.node.id) || (dependent.node.kind === 'file' && knownChanged.has(dependent.node.path))) {
        alreadyChanged = true;
        return false;
      }
      evidenced.add(dependent.node.id);
      return true;
    });
    return { ...finding, dependents };
  });

  const affected = evidenced.size ? `${plural(evidenced.size, 'possible dependent')} found in the indexed source.`
    : !traced ? 'No dependency search was performed.'
    : unverified ? 'No additional dependency could be verified from the recorded source.'
    : alreadyChanged ? 'The only dependents found were themselves changed by this PR.'
    : 'No dependents found in the code checked.';
  const limits: Gap[] = Array.from(gaps, ([detail, paths]) => ({ detail, paths: [...paths] }));
  return { findings, affected, limits };
}
