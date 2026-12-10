import type { RepositorySummary } from '../api.ts';
import { importView, waitingForGithub } from '../state-view.ts';

/** A thin progress line under the header while merged pull requests are indexed; failures offer another repository. */
export function ImportLine({ repository, onChooseAnother }: { repository?: RepositorySummary; onChooseAnother: () => void }) {
  if (!repository) return null;
  const view = importView(repository);
  if (view.kind === 'pending') {
    return (
      <div className="import-line" role="status">
        <span className="import-line-bar" aria-hidden="true" />
        <span className="import-line-text">{view.stage}…</span>
      </div>
    );
  }
  if (view.kind === 'rate-limited') {
    return (
      <div className="import-line is-waiting" role="status">
        <span className="import-line-bar" aria-hidden="true" />
        <span className="import-line-text">{waitingForGithub(view.reason) ?? 'Waiting for GitHub'}. The import resumes automatically.</span>
      </div>
    );
  }
  if (view.kind === 'failed') {
    return (
      <div className="import-failed" role="alert">
        <span>The import failed: {view.reason}</span>
        <button type="button" onClick={onChooseAnother}>
          Open another repository
        </button>
      </div>
    );
  }
  return null;
}
