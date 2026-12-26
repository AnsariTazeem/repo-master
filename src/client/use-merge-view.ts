import { useEffect, useMemo, useState } from 'react';
import type { ImpactResult, MergeInventory, OverviewResult, IndexingState } from './api.ts';
import { backoffDelay } from './indexing.ts';
import type { Loadable } from './hooks.ts';
import { cachedView, canRetryView, isFinished, loadView, viewKey, type MergeView, type MergeViewBody } from './merge-views.ts';

/** Re-read an unfinished view without dropping the last usable report. Only the selected PR schedules polls. */
export function useMergeView(repository: { id: string; owner: string; name: string; accessScope?:string } | undefined, merge: number | undefined) {
  const key = repository && merge ? viewKey(repository, merge) : undefined;
  const [result, setResult] = useState<{ key: string; value: Loadable<MergeViewBody>; paused?: boolean }>();
  const [attempt, setAttempt] = useState(0);
  const remembered = repository && merge ? cachedView(repository, merge) : undefined;
  const shown = result?.key === key ? result : undefined;

  useEffect(() => {
    if (!key || !repository || !merge || remembered) return;
    let current = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let consecutiveFailures = 0;

    const read = async (fresh: boolean) => {
      try {
        const value = await loadView(repository, merge, { fresh });
        if (!current) return;
        setResult({ key, value: { state: 'ready', value } });
        consecutiveFailures = 0;
        if (!isFinished(value)) timer = setTimeout(() => void read(true), backoffDelay(0));
      } catch (error) {
        if (!current) return;
        if (canRetryView(error) && consecutiveFailures < 2) {
          timer = setTimeout(() => void read(true), backoffDelay(consecutiveFailures++));
          return;
        }
        setResult((previous) => ({
          key, paused: true,
          value: previous?.key === key && previous.value.state === 'ready' ? previous.value : { state: 'error' },
        }));
      }
    };
    void read(false);
    return () => { current = false; clearTimeout(timer); };
    // A revision's session cache and in-flight GET are shared with the existing hover prefetch.
  }, [key, attempt]);

  const retryView = () => {
    if (!key || !shown?.paused) return;
    setResult({ key, value: shown.value.state === 'error' ? { state: 'loading' } : shown.value });
    setAttempt((n) => n + 1);
  };
  const view = useMemo<Loadable<MergeViewBody> | undefined>(
    () => !key ? undefined : remembered ? { state: 'ready', value: remembered } : shown?.value ?? { state: 'loading' },
    [key, remembered, shown],
  );
  return { view, viewPaused: !remembered && !!shown?.paused, retryView };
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
