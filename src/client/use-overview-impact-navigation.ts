import { useMemo } from 'react';
import type { ImpactResult, IndexingState, MergeRecord, OverviewResult, RepositorySummary } from './api.ts';
import type { Loadable } from './hooks.ts';
import { overviewImpactSymbols } from './overview-view.ts';
import { workspaceStore, type Selection } from './store.ts';

/** Connect the current Overview to the already-loaded base Impact view, never a narrowed expansion. */
export function useOverviewImpactNavigation({ repository, merge, selection, overview, impact }: {
  repository?: RepositorySummary;
  merge?: MergeRecord;
  selection: Selection;
  overview?: Loadable<OverviewResult | IndexingState>;
  impact?: Loadable<ImpactResult | IndexingState>;
}) {
  const overviewReport = overview?.state === 'ready' && overview.value.state === 'available' ? overview.value : undefined;
  const baseImpact = impact?.state === 'ready' && impact.value.state === 'available' ? impact.value : undefined;
  const impactSymbols = useMemo(() => overviewImpactSymbols(
    repository && merge && selection.merge === merge.number ? {
      repository: repository.id, merge: merge.number, comparison: { before: merge.before, landed: merge.landed },
    } : undefined, overviewReport, baseImpact,
  ), [repository?.id, merge?.number, merge?.before, merge?.landed, selection.merge, overviewReport, baseImpact]);

  const openImpactEndpoint = (endpoint: string) => {
    const initial = workspaceStore().getState();
    if (initial.repository !== selection.repository || initial.merge !== selection.merge || initial.reportTab !== 'overview') return;
    initial.openImpactEndpoint(endpoint);
    requestAnimationFrame(() => {
      const current = workspaceStore().getState();
      if (current.repository !== selection.repository || current.merge !== selection.merge || current.reportTab !== 'impact'
        || current.impactSelection?.endpoint !== endpoint || current.impactSelection?.dependent) return;
      const button = document.querySelector<HTMLButtonElement>('#report-impact-panel [data-distance="direct"] .impact-endpoint[aria-expanded="true"]');
      (button ?? document.getElementById('report-impact-tab'))?.focus();
    });
  };
  return { impactSymbols, openImpactEndpoint };
}
