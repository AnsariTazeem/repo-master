import { type IndexStatus, type MergeIndex, type MergeRecord, type RepositoryComparisonInput, repositoryId } from '../repositories/index.ts';

export interface IndexStatusBody {
  repository: string;
  merge: number;
  status: IndexStatus;
  reason?: string;
  progress?: { done: number; total: number };
}

/** The response of a report that is still being prepared by the background indexer. */
export interface IndexingState {
  repository: string;
  merge: number;
  comparison: { before: string; landed: string };
  state: 'indexing';
  status: 'inventory-ready' | 'indexing';
  progress?: { done: number; total: number };
}

/** Merges that were never queued for background indexing count as inventory ready. */
export const indexOf = (merge: MergeRecord): MergeIndex => merge.index ?? { status: 'inventory-ready' };

export const indexStatusBody = (repository: RepositoryComparisonInput, merge: MergeRecord): IndexStatusBody => {
  const { status, reason, progress } = indexOf(merge);
  return {
    repository: repositoryId(repository),
    merge: merge.number,
    status,
    ...(reason ? { reason } : {}),
    ...(progress ? { progress } : {}),
  };
};

export const indexingState = (repository: RepositoryComparisonInput, merge: MergeRecord): IndexingState => ({
  repository: repositoryId(repository),
  merge: merge.number,
  comparison: { before: merge.before, landed: merge.landed },
  state: 'indexing',
  status: merge.index?.status === 'indexing' ? 'indexing' : 'inventory-ready',
  ...(merge.index?.progress ? { progress: merge.index.progress } : {}),
});
