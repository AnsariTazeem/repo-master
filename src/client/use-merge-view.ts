import { useEffect, useMemo, useState } from 'react';
import type { ImpactResult, MergeInventory, OverviewResult, IndexingState } from './api.ts';
import { backoffDelay } from './indexing.ts';
import type { Loadable } from './hooks.ts';
import { cachedView, isFinished, loadView, viewKey, type MergeView, type MergeViewBody } from './merge-views.ts';

/** The view of a merge: remembered for the session, requested at once, and asked for again while parts are still being prepared. */
export function useMergeView(repository: { id: string; owner: string; name: string } | undefined, merge: number | undefined): Loadable<MergeViewBody> | undefined {
  const key = repository && merge ? viewKey(repository, merge) : undefined;
  const [result, setResult] = useState<{ key: string; value: Loadable<MergeViewBody> }>();
  const [tick, setTick] = useState(0);
  const remembered = repository && merge ? cachedView(repository, merge) : undefined;

  const shown = result && result.key === key ? result.value : undefined;
  const waiting = shown?.state === 'ready' && !isFinished(shown.value);

  useEffect(() => {
    if (!key || !repository || !merge || remembered) return;
    let current = true;
    loadView(repository, merge, { fresh: waiting })
      .then((value) => current && setResult({ key, value: { state: 'ready', value } }))
      .catch(() => current && setResult((previous) => (previous?.key === key && previous.value.state === 'ready' ? previous : { key, value: { state: 'error' } })));
    return () => {
      current = false;
    };
  }, [key, tick, !!remembered]);

  useEffect(() => {
    if (!waiting) return;
    const timer = setTimeout(() => setTick((value) => value + 1), backoffDelay(0));
    return () => clearTimeout(timer);
  }, [waiting, shown]);

  return useMemo<Loadable<MergeViewBody> | undefined>(
    () => (!key ? undefined : remembered ? { state: 'ready', value: remembered } : shown ?? { state: 'loading' }),
    [key, remembered, shown],
  );
}

type Part<T> = Loadable<T> | undefined;

/** The parts of a view as the panels read them. A merge that cannot be analysed answers each part with its reason. */
export function viewParts(view: Loadable<MergeViewBody> | undefined): {
  inventory: Part<MergeInventory>;
  overview: Part<OverviewResult | IndexingState>;
  impact: Part<ImpactResult | IndexingState>;
  summary: MergeView['summary'] | undefined;
} {
  if (!view || view.state !== 'ready') {
    const waiting = view as Loadable<never> | undefined;
    return { inventory: waiting, overview: waiting, impact: waiting, summary: undefined };
  }
  const body = view.value;
  if (body.state === 'unavailable') {
    const same = { state: 'ready' as const, value: body };
    return { inventory: same, overview: same, impact: same, summary: undefined };
  }
  return {
    inventory: { state: 'ready', value: body.files },
    overview: { state: 'ready', value: body.overview as OverviewResult | IndexingState },
    impact: { state: 'ready', value: body.impact as ImpactResult | IndexingState },
    summary: body.summary,
  };
}
