import { useEffect, useId, useRef, useState, type FormEvent } from 'react';
import { repositoryBranchDisplay } from '../repository-branch.ts';
import { ArrowRight, ChevronRight, GitBranch, LoaderCircle, Trash2 } from 'lucide-react';
import { addRepository, removeRepository, verifySavedRepository, type RepositorySummary, type SavedRepositoryAddress } from '../api.ts';
import { repositoryAccessCurrent } from '../repository-access.ts';
import { linkedRepositoryUrl } from '../linked-repository.ts';
import type { Selection } from '../store.ts';
import { parseRepositoryInput } from '../repository-input.ts';
import { classifyStartFailure } from '../start-failure.ts';
import { importView, waitingForGithub } from '../state-view.ts';
import { useWorkspace, workspaceStore } from '../store.ts';
import superlinkedMark from '../assets/entry/superlinked.svg';
import githubMark from '../assets/entry/github-mark.svg';
import '../entry.css';
import { ProductHeader } from './product-header.tsx';

/** Short status text for a repository card. */
export function repositoryStatusLabel(repository: Pick<RepositorySummary, 'status' | 'failureReason' | 'mergeProgress'>): string {
  const view = importView(repository);
  if (view.kind === 'ready') return repository.status === 'partial' ? 'Partly imported' : 'Ready';
  if (view.kind === 'pending') return view.stage;
  if (view.kind === 'rate-limited') return waitingForGithub(view.reason) ?? 'Waiting for GitHub';
  return 'Import failed';
}

type Attempt = { phase: 'sending' } | { phase: 'error'; error?: string; pullNumber?: number };

function ProviderCredit({ name, logo, href, detail }: { name: string; logo: string; href: string; detail: string }) {
  const descriptionId = useId();
  const [dismissed, setDismissed] = useState(false);
  return <a className="entry-provider" href={href} aria-label={name} aria-describedby={descriptionId}
    data-dismissed={dismissed || undefined} onPointerEnter={() => setDismissed(false)} onFocus={() => setDismissed(false)}
    onKeyDown={(event) => {
      if (event.key === 'Escape') { event.preventDefault(); setDismissed(true); }
    }} target="_blank" rel="noopener noreferrer">
    <img src={logo} alt="" width="20" height="20" />{name}
    <span className="entry-tip" role="tooltip" id={descriptionId}>{detail}</span>
  </a>;
}

/** Cancel stale completions when navigation replaces this entry point. */
function useOpenRequest() {
  const request = useRef<AbortController | undefined>(undefined);
  useEffect(() => () => request.current?.abort(), []);
  return request;
}

/** An owned repository can still be missing the specific merge the visitor was sent. */
export function OpenMissingMerge({ repository, number, onOpened }: {
  repository: RepositorySummary;
  number: number;
  onOpened(): void;
}) {
  const request = useOpenRequest();
  const [attempt, setAttempt] = useState<Attempt | { phase: 'accepted' }>();
  const open = async () => {
    if (request.current) return;
    const controller = new AbortController();
    request.current = controller;
    setAttempt({ phase: 'sending' });
    try {
      await addRepository(`https://github.com/${repository.id}`, '', number, controller.signal);
      if (!controller.signal.aborted) {
        setAttempt({ phase: 'accepted' });
        onOpened();
      }
    } catch (error) {
      if (!controller.signal.aborted) setAttempt({ phase: 'error', error: error instanceof Error ? error.message : undefined });
    } finally {
      request.current = undefined;
    }
  };
  const busy = attempt?.phase === 'sending';
  const failure = attempt?.phase === 'error' ? classifyStartFailure(attempt.error, number) : undefined;
  return (
    <div className="unavailable">
      <p role="status">{attempt?.phase === 'accepted' ? `Checking the comparison for PR #${number}…` : `PR #${number} is not a recorded merge for this repository.`}</p>
      {attempt?.phase === 'accepted' ? (
        <button type="button" onClick={onOpened}>Check again</button>
      ) : (
        <button type="button" disabled={busy} aria-busy={busy} onClick={() => void open()}>
          {busy ? `Opening PR #${number}…` : `Open PR #${number}`}
        </button>
      )}
      {failure && <p role="alert">{failure.title}. {failure.detail}</p>}
    </div>
  );
}

const historyPageSize = 3;

/** Full-page start screen: opens an added repository or imports a new one. */
export function StartPage({
  repositories,
  savedAddresses = [],
  compact,
  linked,
  loaded,
  onAdded,
  onOpen,
}: {
  repositories: RepositorySummary[];
  savedAddresses?: SavedRepositoryAddress[];
  compact: boolean;
  linked?: Selection;
  loaded?: 'loading' | 'error' | 'ready';
  /** Called after a repository was submitted or removed, so the list can be reloaded. */
  onAdded: (added?: RepositorySummary) => void;
  onOpen: (id: string, pullNumber?: number) => void;
}) {
  const inputId = useId();
  const branchId = useId();
  const historyId = useId();
  const [requestedPage, setRequestedPage] = useState(0);
  const visibleCurrent = repositories.filter(repositoryAccessCurrent);
  const rows = [
    ...visibleCurrent.map(repository=>({kind:'current' as const,id:repository.id,repository})),
    ...savedAddresses.filter(saved=>!visibleCurrent.some(repo=>repo.id.toLowerCase()===`${saved.owner}/${saved.name}`.toLowerCase()))
      .map(saved=>({kind:'saved' as const,id:`${saved.owner}/${saved.name}`,saved})),
  ];
  const pageCount = Math.ceil(rows.length / historyPageSize);
  const page = Math.min(requestedPage, Math.max(0, pageCount - 1));
  const first = page * historyPageSize;
  const visibleRows = rows.slice(first, first + historyPageSize);
  // Keep the current page valid if removing the last row shortens the list.
  useEffect(() => {
    if (loaded === 'ready' && page !== requestedPage) setRequestedPage(page);
  }, [loaded, page, requestedPage]);
  const linkedUrl = linkedRepositoryUrl(linked);
  const [value, setValue] = useState(linkedUrl ?? '');
  const request = useOpenRequest();
  const exitTimer = useRef<number | undefined>(undefined);
  useEffect(() => () => window.clearTimeout(exitTimer.current), []);
  const [touched, setTouched] = useState(false);
  const [attempt, setAttempt] = useState<Attempt>();
  const [notice,setNotice]=useState<string>();
  const [removing, setRemoving] = useState<string>();
  const [removeError, setRemoveError] = useState<string>();
  const [leaving, setLeaving] = useState(false);
  const branch = useWorkspace((state) => state.branch);
  const input = useRef<HTMLInputElement>(null);
  const parsed = value.trim() ? parseRepositoryInput(value) : undefined;
  const pullNumber = parsed?.ok ? parsed.pullNumber : undefined;
  const known = parsed?.ok ? visibleCurrent.find((candidate) => candidate.id.toLowerCase() === parsed.id.toLowerCase()) : undefined;
  const intent = parsed?.ok ? savedAddresses.find(saved => `${saved.owner}/${saved.name}`.toLowerCase()===parsed.id.toLowerCase()) : undefined;
  const invalid = touched ? (parsed ? (parsed.ok ? undefined : parsed.message) : 'Enter a repository as owner/name or a GitHub URL.') : parsed && !parsed.ok && value.trim().length > 3 ? parsed.message : undefined;
  const busy = attempt?.phase === 'sending';

  /** Plays the exit animation, then hands over to the workspace. */
  const open = (id: string, target?: number, added?: RepositorySummary) => {
    const finish = () => {
      if (added) onAdded(added);
      onOpen(id, target);
    };
    const reduced = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
    if (reduced) return finish();
    setLeaving(true);
    exitTimer.current = window.setTimeout(finish, 180);
  };

  const submit = async (event?: FormEvent) => {
    event?.preventDefault();
    if (request.current || busy || leaving) return;
    setTouched(true);
    const result = parseRepositoryInput(value);
    if (!result.ok) return input.current?.focus();
    if (known && repositoryAccessCurrent(known) && result.pullNumber === undefined) return open(known.id);
    const controller = new AbortController();
    request.current = controller;
    setAttempt({ phase: 'sending' });
    setNotice(undefined);
    try {
      const added = intent?.state==='needs-verification'&&result.pullNumber===undefined&&!branch.trim()
        ? await verifySavedRepository(intent,controller.signal)
        : await addRepository(result.url, result.pullNumber === undefined ? branch.trim() : '', result.pullNumber, controller.signal,intent?.state==='needs-reimport');
      if (!controller.signal.aborted) {
        if(added.accessState||!repositoryAccessCurrent(added)){onAdded();setAttempt(undefined);setNotice('Repository saved. Verify that it is public to continue.');}
        else open(added.id, result.pullNumber, added);
      }
    } catch (error) {
      if (!controller.signal.aborted) setAttempt({ phase: 'error', error: error instanceof Error ? error.message : undefined, pullNumber: result.pullNumber });
    } finally {
      request.current = undefined;
    }
  };

  const openSaved=async(saved:SavedRepositoryAddress)=>{
    if(request.current||busy||leaving)return;
    const controller=new AbortController();request.current=controller;
    setAttempt({phase:'sending'});setNotice(undefined);
    try{
      const id=`${saved.owner}/${saved.name}`;
      const target=linked?.repository?.toLowerCase()===id.toLowerCase()?linked.merge:undefined;
      const added=saved.state==='needs-reimport'
        ? await addRepository(`https://github.com/${id}`,target===undefined?saved.branch??'':'',target,controller.signal,true)
        : await verifySavedRepository(saved,controller.signal);
      if(!controller.signal.aborted){
        if(added.accessState||!repositoryAccessCurrent(added)){onAdded();setAttempt(undefined);setNotice('Repository saved. Verify that it is public to continue.');}
        else open(added.id,target,added);
      }
    }catch(error){
      if(!controller.signal.aborted){onAdded();setAttempt(undefined);setNotice(error instanceof Error?error.message:'The saved repository could not be verified.');}
    }finally{request.current=undefined;}
  };

  const remove = async (repository: Pick<RepositorySummary,'owner'|'name'|'id'>) => {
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

  const failure = attempt?.phase === 'error' ? classifyStartFailure(attempt.error, attempt.pullNumber) : undefined;
  return (
    <div className={`start-shell${leaving ? ' is-leaving' : ''}`}>
      <ProductHeader />
      <main className="start-page" aria-labelledby="start-heading">
        <section className="start-hero">
          <h1 id="start-heading">Understand a GitHub repository or the impact of a merged pull request.</h1>
          {linkedUrl && linkedUrl === value && <p className="start-lead">Open this public GitHub link to add it to your workspace.
            {linked?.report === 'diff' && linked.path && <> You’ll return to the diff for <code>{linked.path}</code>.</>}
          </p>}
          <div className="start-card">
            <form onSubmit={submit} noValidate>
              <label className="sr-only" htmlFor={inputId}>Public GitHub URL: repository or merged pull request</label>
              <div className="entry-composer">
                <img className="entry-github-mark" src={githubMark} alt="" width="20" height="20" />
                <input
                  ref={input}
                  id={inputId}
                  className="start-input"
                  type="text"
                  inputMode="url"
                  autoComplete="off"
                  disabled={busy || leaving}
                  autoCapitalize="off"
                  spellCheck={false}
                  placeholder={compact ? 'GitHub link or owner/repo' : 'Paste a GitHub link or owner/repo'}
                  value={value}
                  aria-invalid={!!invalid}
                  aria-describedby={invalid ? `${inputId}-error` : undefined}
                  onChange={(event) => {
                    setValue(event.target.value);
                    if (attempt?.phase === 'error') setAttempt(undefined);
                  }}
                />
                <button type="submit" className="start-primary" disabled={busy || leaving} aria-busy={busy}
                  aria-label={busy ? 'Opening…' : pullNumber === undefined ? 'Open repository' : `Open PR #${pullNumber}`}>
                  {busy ? <LoaderCircle size={15} className="spin" aria-hidden="true" /> : null}
                  <span>{busy ? 'Opening…' : pullNumber === undefined ? 'Open' : <>Open PR<span className="entry-pr-number"> #{pullNumber}</span></>}</span>
                  {!busy && <ArrowRight size={14} aria-hidden="true" />}
                </button>
              </div>
              {invalid && (
                <p id={`${inputId}-error`} className="start-error" role="alert">
                  {invalid}
                </p>
              )}
              {pullNumber === undefined && (
                <details className="start-branch" open={!!branch || undefined}>
                  <summary>
                    <ChevronRight size={14} aria-hidden="true" /> Specify branch
                  </summary>
                  <label htmlFor={branchId}>{known?.branch ? 'Recorded branch' : known ? 'Branch metadata' : 'Branch'}</label>
                  {known ? (
                    <input id={branchId} className="start-input" type="text" readOnly value={repositoryBranchDisplay(known).label} title={repositoryBranchDisplay(known).description} />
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
              )}
            </form>
            {notice && <p className="start-lead" role="status">{notice}</p>}
            {failure && (
              <div className={`start-failure failure-${failure.kind}`} role="alert">
                <strong>{failure.title}</strong>
                <p>{failure.detail}</p>
                <button type="button" disabled={busy || leaving} onClick={() => void submit()}>
                  Try again
                </button>
              </div>
            )}
          </div>
        </section>
        <section className="start-list" aria-labelledby="start-added">
          <div className="start-list-heading">
            <h2 id="start-added">Previously opened</h2>
            {loaded === 'ready' && pageCount > 1 && (
              <nav className="entry-history-pager" aria-label="Repository history pages">
                <span aria-live="polite" aria-atomic="true">{first + 1}–{first + visibleRows.length} of {rows.length}</span>
                <button type="button" aria-label="Previous repositories" aria-controls={historyId}
                  aria-disabled={page === 0} onClick={() => { if (page > 0) setRequestedPage(page - 1); }}>
                  <ChevronRight size={15} aria-hidden="true" className="entry-page-back" />
                </button>
                <button type="button" aria-label="Next repositories" aria-controls={historyId}
                  aria-disabled={page + 1 >= pageCount} onClick={() => { if (page + 1 < pageCount) setRequestedPage(page + 1); }}>
                  <ChevronRight size={15} aria-hidden="true" />
                </button>
              </nav>
            )}
          </div>
          {loaded === 'error' ? (
            <div className="start-failure" role="alert">
              <strong>The repository list could not be loaded</strong>
              <p>Check your connection, then try again.</p>
              <button type="button" disabled={busy || leaving} onClick={() => onAdded()}>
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
          ) : !rows.length ? (
            <p className="start-empty" role="status">
              Repositories you open appear here.
            </p>
          ) : (
            <ul id={historyId} className="entry-history-rows">
              {visibleRows.map(row => (
                <li key={row.id}>
                  <button type="button" className="repository-card" disabled={busy || leaving}
                    aria-label={row.kind==='saved'?`${row.saved.state==='needs-reimport'?'Reimport':'Verify'} ${row.id}`:undefined}
                    onClick={() => row.kind==='current'?open(row.id):void openSaved(row.saved)}>
                    <span className="repository-card-name" title={row.id}>{row.id}</span>
                    <span className="repository-card-meta" title={row.kind === 'current' ? repositoryBranchDisplay(row.repository).description : undefined}>
                      <GitBranch size={12} aria-hidden="true" /> {row.kind==='current'?repositoryBranchDisplay(row.repository).label:row.saved.branch??'Saved'}
                    </span>
                    <span className={`repository-card-status status-${row.kind==='current'?row.repository.status:'queued'}`}>{row.kind==='current'?repositoryStatusLabel(row.repository):row.saved.state==='needs-reimport'?'Reimport required':'Verify again'}</span>
                  </button>
                  <button type="button" className="repository-remove"
                    aria-label={`Remove ${row.id}`} disabled={busy || leaving || removing===row.id}
                    onClick={() => void remove(row.kind==='current'?row.repository:{id:row.id,...row.saved})}>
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
        <footer className="entry-credit">
          <span>Inference by</span>
          <ProviderCredit name="Superlinked" logo={superlinkedMark} href="https://superlinked.com/"
            detail="Optional inference for written summaries and source-backed answers" />
        </footer>
      </main>
    </div>
  );
}
