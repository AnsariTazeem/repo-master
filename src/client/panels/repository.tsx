import { useState, type FormEvent } from 'react';
import { Plus } from 'lucide-react';
import {
  addRepository,
  type RepositorySummary,
} from '../api.ts';
import { importView, waitingForGithub } from '../state-view.ts';

export async function checkHealth(signal: AbortSignal) {
  const response = await fetch('/api/health', { signal });
  if (!response.ok || (await response.json()).status !== 'ok') throw new Error('API health check failed');
}

export function AddRepository({
  repositories,
  onAdded,
}: {
  repositories: RepositorySummary[];
  onAdded: (id: string) => void;
}) {
  const [url, setUrl] = useState('');
  const [branch, setBranch] = useState('');
  const [attempt, setAttempt] = useState<{ phase: 'sending' | 'error' | 'sent'; id?: string; error?: string }>();

  const submit = async (nextUrl: string, nextBranch: string) => {
    setAttempt({ phase: 'sending' });
    try {
      const added = await addRepository(nextUrl.trim(), nextBranch.trim());
      setAttempt({ phase: 'sent', id: added.id });
      onAdded(added.id);
    } catch (error) {
      setAttempt({ phase: 'error', error: error instanceof Error ? error.message : 'The repository could not be added.' });
    }
  };
  const onSubmit = (event: FormEvent) => {
    event.preventDefault();
    void submit(url, branch);
  };

  const added = attempt?.id ? repositories.find((candidate) => candidate.id === attempt.id) : undefined;
  const view = added ? importView(added) : undefined;
  let state;
  if (attempt?.phase === 'sending') state = <p role="status">Adding the repository…</p>;
  else if (attempt?.phase === 'error' || view?.kind === 'failed') {
    state = (
      <div className="add-repository-failed" role="alert">
        <strong>Import failed</strong>
        <p>{attempt?.phase === 'error' ? attempt.error : view?.kind === 'failed' ? view.reason : 'The import failed.'}</p>
        <button type="button" onClick={() => void submit(url, branch)}>
          Retry
        </button>
      </div>
    );
  } else if (view?.kind === 'rate-limited') {
    state = (
      <div className="add-repository-limited" role="status">
        <strong>{waitingForGithub(view.reason)}</strong>
        <p>The import resumes automatically when GitHub allows requests again.</p>
      </div>
    );
  } else if (attempt?.phase === 'sent' && (!view || view.kind === 'pending')) {
    state = (
      <p role="status" className="import-progress">
        Importing {attempt.id}: {view?.kind === 'pending' ? view.stage : 'Waiting to start'}…
      </p>
    );
  } else if (added && view?.kind === 'ready') {
    state = (
      <p role="status">
        {added.id} is ready{view.note ? `. ${view.note}` : '.'}
      </p>
    );
  }

  return (
    <details className="add-repository">
      <summary>
        <Plus size={14} aria-hidden="true" />
        <span className="add-label">Add repository</span>
      </summary>
      <div className="add-repository-panel">
      <form onSubmit={onSubmit}>
        <label>
          Repository URL
          <input
            type="url"
            required
            placeholder="https://github.com/owner/name"
            value={url}
            onChange={(event) => setUrl(event.target.value)}
          />
        </label>
        <label>
          Branch (optional)
          <input type="text" placeholder="default branch" value={branch} onChange={(event) => setBranch(event.target.value)} />
        </label>
        <button type="submit" disabled={attempt?.phase === 'sending'}>
          Add
        </button>
      </form>
      {state}
      </div>
    </details>
  );
}
