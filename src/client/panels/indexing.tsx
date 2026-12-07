import { indexingLabel, type IndexingState } from '../indexing.ts';

/** Shown in place of a report while the merge is indexed in the background. */
export function IndexingNotice({ title, state }: { title: string; state: Pick<IndexingState, 'status' | 'progress'> }) {
  const { progress } = state;
  return (
    <div className="unavailable indexing" role="status" data-indexing={state.status}>
      <strong>{title}</strong>
      <p>{indexingLabel(state)} This view refreshes when indexing finishes.</p>
      {progress && progress.total > 0 && <progress value={progress.done} max={progress.total} aria-label="Indexing progress" />}
    </div>
  );
}
