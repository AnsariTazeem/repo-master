import { useState, type FormEvent } from 'react';
import {
  addRepository,
  type RepositorySummary,
} from '../api.ts';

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
  let state;
  if (attempt?.phase === 'sending') state = <p role="status">Adding the repository…</p>;
  else if (attempt?.phase === 'error' || added?.status === 'failed') {
    state = (
      <div className="add-repository-failed" role="alert">
        <strong>Import failed</strong>
        <p>{attempt?.phase === 'error' ? attempt.error : (added?.failureReason ?? 'The import failed.')}</p>
        <button type="button" onClick={() => void submit(url, branch)}>
          Retry
        </button>
      </div>
    );
  } else if (attempt?.phase === 'sent' && (!added || added.status === 'queued' || added.status === 'importing')) {
    state = <p role="status">Importing {attempt.id}…</p>;
  } else if (added) {
    state = (
      <p role="status">
        {added.id} is ready{added.status === 'partial' && added.failureReason ? `. ${added.failureReason}` : '.'}
      </p>
    );
  }

  return (
    <details className="add-repository">
      <summary>Add repository</summary>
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
