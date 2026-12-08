import type { IndexingState } from '../server/merges/index-status.ts';
import type { MergeRecord } from '../server/repositories/catalog.ts';

export type { IndexingState };

const firstDelayMs = 1000;
const longestDelayMs = 8000;

/** Wait before poll number `attempt` (from 0): 1 s, doubling up to 8 s. */
export const backoffDelay = (attempt: number) => Math.min(firstDelayMs * 2 ** Math.max(0, attempt), longestDelayMs);

export const isIndexingState = (value: unknown): value is IndexingState =>
  typeof value === 'object' && value !== null && (value as { state?: unknown }).state === 'indexing';

/** True while a merge waits for or undergoes background indexing. */
export const isIndexPending = (merge: Pick<MergeRecord, 'index'>) =>
  merge.index?.status === 'inventory-ready' || merge.index?.status === 'indexing';

export function indexingLabel(state: Pick<IndexingState, 'status' | 'progress'>) {
  const { progress } = state;
  if (state.status === 'inventory-ready' || !progress || !progress.total) return 'Waiting for the indexer to start.';
  return `Indexing step ${Math.min(progress.done + 1, progress.total)} of ${progress.total}.`;
}

export const indexNote = (index: MergeRecord['index']) =>
  index?.status === 'inventory-ready' ? 'Index queued' : index?.status === 'indexing' ? 'Indexing…' : index?.status === 'failed' ? 'Index failed' : undefined;
