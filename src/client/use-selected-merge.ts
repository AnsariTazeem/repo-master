import { useMemo } from 'react';
import { findMerge, type MergeRecord, type RepositorySummary } from './api.ts';
import { isPending } from './format.ts';
import { usePolled, type Loadable } from './hooks.ts';
import { isIndexPending } from './indexing.ts';
import { useMergeView, viewParts } from './use-merge-view.ts';

export type MergeSelectionStatus =
  | { kind: 'opening' | 'request-failed' | 'not-recorded' | 'preparing'; number: number }
  | { kind: 'unavailable'; number: number; reason?: string };

/** A report must not imply that an unknown or unfinished comparison has no effects. */
export function mergeSelectionStatus(number: number | undefined, selected: Loadable<MergeRecord | undefined> | undefined): MergeSelectionStatus | undefined {
  if (!number) return undefined;
  if (selected?.state === 'error') return { kind: 'request-failed', number };
  if (selected?.state !== 'ready') return { kind: 'opening', number };
  if (!selected.value) return { kind: 'not-recorded', number };
  if (isPending(selected.value.status)) return { kind: 'preparing', number };
  if (selected.value.status === 'failed') return { kind: 'unavailable', number, reason: selected.value.reason };
  return undefined;
}

/** Reads one exact PR and polls its import/index progress independently of the history page. */
export function useSelectedMerge(repository: RepositorySummary | undefined, number: number | undefined, direct: boolean) {
  const [selected, retry] = usePolled(
    repository && number ? (signal) => findMerge(repository, number, signal, { direct }) : undefined,
    `merge:${repository?.id}:${repository?.accessScope??''}:${number}:${direct}`,
    isPending(repository?.status),
    repository?.status,
    (found) => !!found && (isIndexPending(found) || isPending(found.status)),
  );
  const merge = selected?.state === 'ready' ? selected.value : undefined;
  const status = mergeSelectionStatus(number, selected);
  // Direct links may open while the comparison is still being imported. Existing history cards
  // can load the view in parallel with their already-imported record.
  const { view, viewPaused, retryView } = useMergeView(repository, !direct || (merge && !status) ? number : undefined);
  const parts = useMemo(() => viewParts(view), [view]);
  return { merge, status, retry, viewPaused, retryView, ...parts };
}
