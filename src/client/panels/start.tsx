import { useId, useRef, useState, type FormEvent } from 'react';
import { GitBranch, GitMerge, LoaderCircle, MessageSquareQuote, Network, Trash2 } from 'lucide-react';
import { addRepository, removeRepository, type RepositorySummary } from '../api.ts';
import { parseRepositoryInput } from '../repository-input.ts';
import { classifyStartFailure } from '../start-failure.ts';
import { importView, waitingForGithub } from '../state-view.ts';
import { useWorkspace, workspaceStore } from '../store.ts';
import { ThemeToggle } from './shell.tsx';

/** The built-in repository offered as the sample workspace. */
export const sampleRepositoryUrl = 'https://github.com/RocketChat/Rocket.Chat';

/** Short status text for a repository card. */
export function repositoryStatusLabel(repository: Pick<RepositorySummary, 'status' | 'failureReason'>): string {
  const view = importView(repository);
  if (view.kind === 'ready') return repository.status === 'partial' ? 'Partly imported' : 'Ready';
  if (view.kind === 'pending') return view.stage;
  if (view.kind === 'rate-limited') return waitingForGithub(view.reason) ?? 'Waiting for GitHub';
  return 'Import failed';
}

type Attempt = { phase: 'sending' | 'error'; target?: 'url' | 'sample'; error?: string };

const valuePoints = [
  { Icon: Network, title: 'See the structure', text: 'Browse the whole repository as a map of folders and files.' },
  { Icon: GitMerge, title: 'See what merged', text: 'Follow each merged pull request to the files and symbols it touched.' },
  { Icon: MessageSquareQuote, title: 'Ask with sources', text: 'Get answers that cite the exact lines they came from.' },
] as const;

const previewNodes: readonly (readonly [number, number, number])[] = [
  [90, 60, 7], [210, 40, 5], [320, 90, 8], [450, 50, 5], [560, 110, 7], [150, 150, 6], [270, 190, 9],
  [400, 170, 6], [510, 220, 5], [100, 250, 5], [220, 290, 7], [350, 280, 5], [470, 310, 8], [590, 280, 5],
];
const previewEdges: readonly (readonly [number, number])[] = [
  [0, 1], [1, 2], [2, 3], [3, 4], [0, 5], [5, 6], [2, 6], [6, 7], [7, 8], [4, 8], [5, 9], [6, 10], [10, 11], [7, 11], [11, 12], [8, 12], [12, 13], [9, 10],
];

/** A decorative, slowly pulsing sketch of a repository map. Motion stops when reduced motion is requested. */
function MapPreview() {
  return (
    <svg className="start-preview" viewBox="0 0 680 340" preserveAspectRatio="xMidYMid slice" aria-hidden="true" focusable="false">
      {previewEdges.map(([from, to], index) => (
        <line key={index} x1={previewNodes[from][0]} y1={previewNodes[from][1]} x2={previewNodes[to][0]} y2={previewNodes[to][1]} />
      ))}
      {previewNodes.map(([x, y, r], index) => (
        <circle key={index} cx={x} cy={y} r={r} style={{ animationDelay: `${(index % 7) * 0.6}s` }} className={index % 5 === 2 ? 'is-changed' : undefined} />
      ))}
    </svg>
  );
}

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
  const [touched, setTouched] = useState(false);
  const [attempt, setAttempt] = useState<Attempt>();
  const [removing, setRemoving] = useState<string>();
  const [removeError, setRemoveError] = useState<string>();
  const [leaving, setLeaving] = useState(false);
  const branch = useWorkspace((state) => state.branch);
  const theme = useWorkspace((state) => state.theme);
  const input = useRef<HTMLInputElement>(null);
  const parsed = value.trim() ? parseRepositoryInput(value) : undefined;
  const known = parsed?.ok ? repositories.find((candidate) => candidate.id.toLowerCase() === parsed.id.toLowerCase()) : undefined;
  const invalid = touched ? (parsed ? (parsed.ok ? undefined : parsed.message) : 'Enter a repository as owner/name or a GitHub URL.') : parsed && !parsed.ok && value.trim().length > 3 ? parsed.message : undefined;
  const busy = attempt?.phase === 'sending';

  /** Plays the exit animation, then hands over to the workspace. */
  const open = (id: string) => {
    const reduced = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
    if (reduced) return onOpen(id);
    setLeaving(true);
    window.setTimeout(() => onOpen(id), 180);
  };

  const send = async (url: string, target: 'url' | 'sample', branchName: string) => {
    setAttempt({ phase: 'sending', target });
    try {
      const added = await addRepository(url, branchName);
      onAdded();
      open(added.id);
    } catch (error) {
      setAttempt({ phase: 'error', target, error: error instanceof Error ? error.message : undefined });
    }
  };

  const submit = (event?: FormEvent) => {
    event?.preventDefault();
    if (busy) return;
    setTouched(true);
    const result = parseRepositoryInput(value);
    if (!result.ok) return input.current?.focus();
    if (known) return open(known.id);
    void send(result.url, 'url', branch.trim());
  };

  const remove = async (repository: RepositorySummary) => {
    setRemoveError(undefined);
    setRemoving(repository.id);
    try {
      await removeRepository(repository);
      onAdded();
    } catch (error) {
      setRemoveError(error instanceof Error ? error.message : 'The repository could not be removed.');
    } finally {
      setRemoving(undefined);
    }
  };

  const failure = attempt?.phase === 'error' ? classifyStartFailure(attempt.error) : undefined;
  const retry = () => (attempt?.target === 'sample' ? send(sampleRepositoryUrl, 'sample', '') : submit());

  return (
    <div className={`start-shell${leaving ? ' is-leaving' : ''}`}>
      <header className="start-header">
        <span className="brand-mark" aria-hidden="true">R</span>
        <span className="brand">Repo Master</span>
        <span className="header-spacer" />
        <ThemeToggle theme={theme} onToggle={() => workspaceStore().getState().toggleTheme()} />
      </header>
      <main className="start-page" aria-labelledby="start-heading">
        <MapPreview />
        <section className="start-hero">
          <h1 id="start-heading">Open a repository</h1>
          <p className="start-lead">Explore its structure, see what merged, and follow answers back to source.</p>
          <div className="start-card">
            <form onSubmit={submit} noValidate>
              <label htmlFor={inputId}>Public GitHub URL</label>
              <input
                ref={input}
                id={inputId}
                className="start-input"
                type="text"
                inputMode="url"
                autoComplete="off"
                autoCapitalize="off"
                spellCheck={false}
                placeholder="https://github.com/owner/repo"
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
              <details className="start-branch" open={!!branch || undefined}>
                <summary>
                  <GitBranch size={14} aria-hidden="true" /> Use a specific branch
                </summary>
                <label htmlFor={branchId}>Branch</label>
                {known ? (
                  <input id={branchId} className="start-input" type="text" readOnly value={known.defaultBranch} />
                ) : (
                  <input
                    id={branchId}
                    className="start-input"
                    type="text"
                    autoComplete="off"
                    spellCheck={false}
                    placeholder="Repository default branch"
                    value={branch}
                    onChange={(event) => workspaceStore().getState().setBranch(event.target.value)}
                  />
                )}
              </details>
              <button type="submit" className="start-primary" disabled={busy} aria-busy={busy && attempt?.target === 'url'}>
                {busy && attempt?.target === 'url' ? (
                  <>
                    <LoaderCircle size={14} className="spin" aria-hidden="true" /> Opening…
                  </>
                ) : (
                  'Open repository'
                )}
              </button>
            </form>
            {failure && (
              <div className={`start-failure failure-${failure.kind}`} role="alert">
                <strong>{failure.title}</strong>
                <p>{failure.detail}</p>
                <button type="button" onClick={retry}>
                  Try again
                </button>
              </div>
            )}
            <div className="start-divider" role="presentation" />
            <div className="start-sample">
              <h2>Explore the sample workspace</h2>
              <p>Try the graph, merge history, and source evidence with a ready-made repository.</p>
              <button type="button" className="start-secondary" disabled={busy} onClick={() => send(sampleRepositoryUrl, 'sample', '')}>
                {busy && attempt?.target === 'sample' ? (
                  <>
                    <LoaderCircle size={14} className="spin" aria-hidden="true" /> Opening…
                  </>
                ) : (
                  'Open demo repository'
                )}
              </button>
            </div>
          </div>
        </section>
        <ul className="start-values" aria-label="What you can do">
          {valuePoints.map(({ Icon, title, text }) => (
            <li key={title}>
              <Icon size={18} strokeWidth={1.75} aria-hidden="true" />
              <strong>{title}</strong>
              <span>{text}</span>
            </li>
          ))}
        </ul>
        <section className="start-list" aria-labelledby="start-added">
          <h2 id="start-added">Your repositories</h2>
          {loaded === 'error' ? (
            <div className="start-failure" role="alert">
              <strong>The repository list could not be loaded</strong>
              <p>Check your connection, then try again.</p>
              <button type="button" onClick={onAdded}>
                Try again
              </button>
            </div>
          ) : loaded !== 'ready' ? (
            <ul className="repository-skeleton" role="status" aria-busy="true">
              <li className="sr-only">Loading repositories…</li>
              {[0, 1].map((row) => (
                <li key={row} aria-hidden="true">
                  <span className="skeleton-bar" style={{ width: `${55 - row * 15}%` }} />
                </li>
              ))}
            </ul>
          ) : !repositories.length ? (
            <p className="start-empty" role="status">
              Repositories you open appear here.
            </p>
          ) : (
            <ul>
              {repositories.map((repository) => (
                <li key={repository.id}>
                  <button type="button" className="repository-card" onClick={() => open(repository.id)}>
                    <span className="repository-card-name" title={repository.id}>
                      {repository.id}
                    </span>
                    <span className="repository-card-meta">
                      <GitBranch size={12} aria-hidden="true" /> {repository.defaultBranch}
                    </span>
                    <span className={`repository-card-status status-${repository.status}`}>{repositoryStatusLabel(repository)}</span>
                  </button>
                  <button
                    type="button"
                    className="repository-remove"
                    aria-label={`Remove ${repository.id}`}
                    disabled={removing === repository.id}
                    onClick={() => remove(repository)}
                  >
                    <Trash2 size={14} aria-hidden="true" />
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
    </div>
  );
}
