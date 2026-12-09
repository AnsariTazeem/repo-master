import { useEffect, useId, useState, type FormEvent } from 'react';
import { addRepository, removeRepository, type RepositorySummary } from '../api.ts';
import { parseRepositoryInput } from '../repository-input.ts';
import { importView, waitingForGithub } from '../state-view.ts';
import { useWorkspace, workspaceStore } from '../store.ts';

/** Short status text for a repository card. */
export function repositoryStatusLabel(repository: Pick<RepositorySummary, 'status' | 'failureReason'>): string {
  const view = importView(repository);
  if (view.kind === 'ready') return repository.status === 'partial' ? 'Partly imported' : 'Ready';
  if (view.kind === 'pending') return view.stage;
  if (view.kind === 'rate-limited') return waitingForGithub(view.reason) ?? 'Waiting for GitHub';
  return 'Import failed';
}

type Attempt = { phase: 'sending' | 'sent' | 'error'; id?: string; error?: string };

/** Full-page start screen: opens an added repository or imports a new one. */
export function StartPage({
  repositories,
  loaded,
  onAdded,
  onOpen,
}: {
  repositories: RepositorySummary[];
  loaded?: 'loading' | 'error' | 'ready';
  /** Called after a repository was submitted or removed, so the list can be reloaded. */
  onAdded: () => void;
  onOpen: (id: string) => void;
}) {
  const inputId = useId();
  const branchId = useId();
  const [value, setValue] = useState('');
  const [attempt, setAttempt] = useState<Attempt>();
  const [removeError, setRemoveError] = useState<string>();
  const branch = useWorkspace((state) => state.branch);
  const parsed = value.trim() ? parseRepositoryInput(value) : undefined;
  const known = parsed?.ok ? repositories.find((candidate) => candidate.id.toLowerCase() === parsed.id.toLowerCase()) : undefined;
  const invalid = parsed && !parsed.ok ? parsed.message : undefined;

  const sent = attempt?.id ? repositories.find((candidate) => candidate.id === attempt.id) : undefined;
  const view = sent ? importView(sent) : undefined;
  useEffect(() => {
    if (attempt?.phase === 'sent' && sent && view?.kind === 'ready') onOpen(sent.id);
  }, [attempt?.phase, sent?.id, view?.kind]);

  const submit = async (event?: FormEvent) => {
    event?.preventDefault();
    const input = parseRepositoryInput(value);
    if (!input.ok) return setAttempt({ phase: 'error', error: input.message });
    if (known) return onOpen(known.id);
    setAttempt({ phase: 'sending' });
    try {
      const added = await addRepository(input.url, branch.trim());
      setAttempt({ phase: 'sent', id: added.id });
      onAdded();
    } catch (error) {
      setAttempt({ phase: 'error', error: error instanceof Error ? error.message : 'The repository could not be added.' });
    }
  };

  const remove = async (repository: RepositorySummary) => {
    setRemoveError(undefined);
    try {
      await removeRepository(repository);
      onAdded();
    } catch (error) {
      setRemoveError(error instanceof Error ? error.message : 'The repository could not be removed.');
    }
  };

  let state;
  if (attempt?.phase === 'sending') state = <p role="status">Adding the repository…</p>;
  else if (attempt?.phase === 'error' || view?.kind === 'failed') {
    state = (
      <div className="add-repository-failed" role="alert">
        <strong>{attempt?.phase === 'error' ? 'The repository could not be opened' : 'Import failed'}</strong>
        <p>{attempt?.phase === 'error' ? attempt.error : view?.kind === 'failed' ? view.reason : 'The import failed.'}</p>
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
  }

  return (
    <main className="start-page" aria-labelledby="start-heading">
      <section className="start-card">
        <h1 id="start-heading">Repo Master</h1>
        <p className="start-lead">Open a GitHub repository to see what each merged pull request changed and what it may affect.</p>
        <form onSubmit={submit} noValidate>
          <label htmlFor={inputId}>Repository (owner/name or GitHub URL)</label>
          <input
            id={inputId}
            type="text"
            autoComplete="off"
            spellCheck={false}
            placeholder="owner/name"
            value={value}
            aria-invalid={!!invalid}
            aria-describedby={invalid ? `${inputId}-error` : undefined}
            onChange={(event) => {
              setValue(event.target.value);
              if (attempt?.phase === 'error') setAttempt(undefined);
            }}
          />
          {invalid && (
            <p id={`${inputId}-error`} className="start-error" role="alert">
              {invalid}
            </p>
          )}
          <label htmlFor={branchId}>Branch</label>
          {known ? (
            <input id={branchId} type="text" readOnly value={known.defaultBranch} />
          ) : (
            <input
              id={branchId}
              type="text"
              placeholder="Repository default branch"
              value={branch}
              onChange={(event) => workspaceStore().getState().setBranch(event.target.value)}
            />
          )}
          <button type="submit" className="start-primary" disabled={!parsed?.ok || attempt?.phase === 'sending'}>
            Open repository
          </button>
        </form>
        {state}
      </section>
      <section className="start-list" aria-labelledby="start-added">
        <h2 id="start-added">Your repositories</h2>
        {loaded === 'error' ? (
          <p role="status">The repository list could not be loaded. Check that the API is running, then reload the page.</p>
        ) : loaded !== 'ready' ? (
          <p role="status">Loading repositories…</p>
        ) : !repositories.length ? (
          <p role="status">You have not added a repository yet. Enter an owner/name above to add your first one.</p>
        ) : (
          <ul>
            {repositories.map((repository) => (
              <li key={repository.id}>
                <button type="button" className="repository-card" onClick={() => onOpen(repository.id)}>
                  <span className="repository-card-name">{repository.id}</span>
                  <span className="repository-card-meta">Default branch: {repository.defaultBranch}</span>
                  <span className={`repository-card-status status-${repository.status}`}>{repositoryStatusLabel(repository)}</span>
                </button>
                <button type="button" className="repository-remove" aria-label={`Remove ${repository.id}`} onClick={() => remove(repository)}>
                  Remove
                </button>
              </li>
            ))}
          </ul>
        )}
        {removeError && (
          <p className="start-error" role="alert">
            {removeError}
          </p>
        )}
      </section>
    </main>
  );
}
