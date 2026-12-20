import type { ImpactReport } from './api.ts';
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

  // Each symbol counts once, at its shortest path made entirely of symbol evidence.
  // File-only paths show a referencing file, not a verified symbol-to-symbol dependency.
  const symbolHops = new Map<string, number>();
  const referencingFiles = new Set<string>();
  let unverified = false;
  let alreadyChanged = false;
  let fileReferenceInPatch = false;
  const findings = report.findings.map(finding => {
    if (finding.traversal === 'unavailable' && !scopedPaths.has(finding.changed.path)) {
      add(finding.reason ?? 'No dependency search was available for this change.', [finding.changed.path]);
    }
    for (const reason of finding.hidden.reason) add(reason, [finding.changed.path]);
    const dependents = finding.dependents.filter(dependent => {
      const proof = proofForPath(finding, dependent, report.comparison);
      if (proof === 'unverified') {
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
      if (proof === 'symbol' && dependent.node.kind !== 'file') {
        const id = dependent.node.id;
        symbolHops.set(id, Math.min(symbolHops.get(id) ?? dependent.hops, dependent.hops));
      } else if (!knownChanged.has(dependent.node.path)) {
        referencingFiles.add(dependent.node.path);
      } else {
        fileReferenceInPatch = true;
      }
      return true;
    });
    return { ...finding, dependents };
  });

  let directSymbols = 0;
  for (const hops of symbolHops.values()) if (hops === 1) directSymbols++;
  const counts = { directSymbols, indirectSymbols: symbolHops.size - directSymbols, fileReferenceFiles: referencingFiles.size };
  const affected = symbolHops.size || referencingFiles.size ? undefined
    : !traced ? 'No dependency search was performed.'
    : unverified ? 'No additional dependency could be verified from the recorded source.'
    : fileReferenceInPatch ? 'File-level references were found only in files changed by this PR; no additional symbols or files were identified.'
    : alreadyChanged ? 'The only dependents found were themselves changed by this PR.'
    : 'No dependents found in the code checked.';
  const limits: Gap[] = Array.from(gaps, ([detail, paths]) => ({ detail, paths: [...paths] }));
  return { findings, counts, affected, limits };
}
