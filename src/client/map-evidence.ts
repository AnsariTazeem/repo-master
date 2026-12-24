import type { ImpactReport } from './api.ts';
import { describeImpactCoverage } from './impact-coverage.ts';

/** One file line per consecutive cross-file reference. Draw outwards from referenced code
 * to its consumer; never replace a multi-hop proof with an invented direct reference. */
export function impactGraphInput(report: ImpactReport | undefined, inventory: readonly { path: string }[]) {
  const checked = report ? describeImpactCoverage(report, inventory) : undefined;
  const findings = checked?.findings ?? [];
  const impacted = new Set<string>();
  const targetsBySource = new Map<string, Set<string>>();
  for (const finding of findings) {
    for (const dependent of finding.dependents) {
      if (dependent.node.path) impacted.add(dependent.node.path);
      for (const step of dependent.path) {
        const from = step.to.path;
        const to = step.from.path;
        if (!from || !to || from === to) continue;
        const targets = targetsBySource.get(from) ?? new Set<string>();
        targets.add(to);
        if (!targetsBySource.has(from)) targetsBySource.set(from, targets);
      }
    }
  }
  return {
    findings,
    impacted: [...impacted],
    impactEdges: [...targetsBySource].flatMap(([from, targets]) => [...targets].map((to) => ({ from, to }))),
  };
}
