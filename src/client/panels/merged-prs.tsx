import { useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import { ChevronDown, Search } from 'lucide-react';
import { prefetchView, prefetchDelayMs } from '../merge-views.ts';
import { listMergePage, readInventory, type MergeRecord, type RepositorySummary } from '../api.ts';
import { isPending, plural } from '../format.ts';
import { indexNote } from '../indexing.ts';
import { loadingMerges, mergeProgress, waitingForGithub } from '../state-view.ts';
import { ProgressBar, Skeleton } from './states.tsx';
import { mergeRowHeight, mergeRows, mergesNeedingCounts, scrollTopForRow, visibleRange } from '../merge-list.ts';

const unready = (merge: MergeRecord) => merge.status === 'queued' || merge.status === 'importing' || merge.status === 'failed';

const mergeNotes: Record<NonNullable<MergeRecord['status']>, string> = {
  queued: 'Queued',
  importing: 'Importing…',
  browsable: 'Queued',
  failed: 'Import failed',
  partial: 'Submitted patch',
  ready: 'Ready',
};

const pageSize = 50;
const searchDelayMs = 250;
const fallbackViewportHeight = 600;

interface Loaded {
  key: string;
  rows: MergeRecord[];
  nextCursor: string | null;
  olderAvailable: boolean;
}

/** Fetches pages from the start until the already loaded rows are covered again. */
async function reloadRows(repository: RepositorySummary, q: string, count: number, signal: AbortSignal) {
  let rows: MergeRecord[] = [];
  let cursor: string | null = null;
  let olderAvailable = false;
  do {
    const page = await listMergePage(repository, signal, { cursor, q, limit: 100 });
    rows = mergeRows(rows, page.merges);
    cursor = page.nextCursor;
    olderAvailable = page.olderAvailable;
  } while (cursor && rows.length < count);
  return { rows, nextCursor: cursor, olderAvailable };
}

export function MergedPrs({
  repository,
  selected,
  selectedRecord,
  onSelect,
  onLoadOlder,
  fileCount,
}: {
  repository?: RepositorySummary;
  selected?: number;
  /** Exact selection is polled independently of the history page (including older PRs). */
  selectedRecord?: MergeRecord;
  onSelect: (merge: number) => void;
  /** Asks the server to import the next page of older merges. */
  onLoadOlder: () => Promise<void>;
  /** Number of landed files in the selected merge, known once its inventory has loaded. */
  fileCount?: number;
}) {
  const [query, setQuery] = useState('');
  const [term, setTerm] = useState('');
  const [loaded, setLoaded] = useState<Loaded>();
  const [failed, setFailed] = useState(false);
  const [busy, setBusy] = useState(false);
  const [moreFailureKey, setMoreFailureKey] = useState<string>();
  const moreScope = useRef<symbol | undefined>(undefined);
  const moreOperation = useRef<symbol | undefined>(undefined);
  const [attempt, setAttempt] = useState(0);
  const [scrollTop, setScrollTop] = useState(0);
  const [viewportHeight, setViewportHeight] = useState(fallbackViewportHeight);
  const filterId = useId();
  const list = useRef<HTMLDivElement>(null);
  // Resting on a card for a moment asks for its view, so the server starts the summary before the card is opened.
  const hover = useRef<ReturnType<typeof setTimeout>>(undefined);
  const stopHover = () => clearTimeout(hover.current);
  useEffect(() => stopHover, []);
  const startHover = (number: number) => {
    stopHover();
    if (repository) hover.current = setTimeout(() => prefetchView(repository, number), prefetchDelayMs);
  };

  const [focusRow, setFocusRow] = useState<{ index: number }>();
  const [counts, setCounts] = useState<ReadonlyMap<number, number>>(new Map());
  const key = `${repository?.id}:${term}:${attempt}`;
  const pending = isPending(repository?.status);
  const current = loaded?.key === key ? loaded : undefined;

  // A committed repository or search change invalidates an older pagination result,
  // even if the reader returns to the previous search text before it settles.
  useLayoutEffect(() => {
    const scope = Symbol();
    moreScope.current = scope;
    setMoreFailureKey(undefined);
    return () => { if (moreScope.current === scope) moreScope.current = undefined; };
  }, [key]);

  useEffect(() => {
    const timer = setTimeout(() => setTerm(query.trim()), searchDelayMs);
    return () => clearTimeout(timer);
  }, [query]);

  // The first page for this repository and search text.
  useEffect(() => {
    if (!repository) return;
    const request = new AbortController();
    setFailed(false);
    setScrollTop(0);
    if (list.current) list.current.scrollTop = 0;
    listMergePage(repository, request.signal, { q: term, limit: pageSize })
      .then((page) => setLoaded({ key, rows: page.merges, nextCursor: page.nextCursor, olderAvailable: page.olderAvailable }))
      .catch(() => !request.signal.aborted && setFailed(true));
    return () => request.abort();
  }, [key]);

  // While an import runs, and once when it ends, reload what is on screen.
  const count = current?.rows.length ?? 0;
  const [tick, setTick] = useState(0);
  useEffect(() => {
    if (!repository || !loaded || loaded.key !== key) return;
    const request = new AbortController();
    reloadRows(repository, term, Math.max(count, pageSize), request.signal)
      .then((next) => setLoaded({ key, ...next }))
      .catch(() => undefined);
    return () => request.abort();
  }, [tick, repository?.status]);
  useEffect(() => {
    if (!pending) return;
    const timer = setTimeout(() => setTick((value) => value + 1), 1500);
    return () => clearTimeout(timer);
  }, [pending, tick]);

  // The list can shrink on short displays or grow on tall ones; use its real height for keyboard navigation.
  const hasRows = !!current?.rows.length;
  useEffect(() => {
    const element = list.current;
    if (!element || !hasRows) return;
    const measure = () => setViewportHeight(element.clientHeight || fallbackViewportHeight);
    measure();
    const observer = typeof ResizeObserver === 'function' ? new ResizeObserver(measure) : undefined;
    observer?.observe(element);
    return () => observer?.disconnect();
  }, [hasRows]);

  // File counts for the cards on screen, read one merge at a time.
  const windowStart = visibleRange(scrollTop, viewportHeight, current?.rows.length ?? 0);
  const wanted = current ? mergesNeedingCounts(current.rows, windowStart.start, windowStart.end, counts, selected, fileCount) : [];
  const nextCount = wanted[0];
  useEffect(() => {
    setCounts(new Map());
  }, [repository?.id]);
  useEffect(() => {
    if (!repository || nextCount === undefined) return;
    const request = new AbortController();
    readInventory(repository, nextCount, request.signal)
      .then((inventory) => {
        const value = inventory.state === 'available' ? inventory.files.length : -1;
        setCounts((previous) => new Map(previous).set(nextCount, value));
      })
      .catch(() => !request.signal.aborted && setCounts((previous) => new Map(previous).set(nextCount, -1)));
    return () => request.abort();
  }, [repository?.id, nextCount]);

  useEffect(() => {
    if (focusRow) list.current?.querySelector<HTMLElement>(`[data-index="${focusRow.index}"] button`)?.focus();
  }, [focusRow]);

  if (!repository) return <div className="merged-prs"><Skeleton label="Loading merged PRs." rows={6} /></div>;

  const { nextCursor, olderAvailable } = current ?? {};
  const pageRows = current?.rows ?? [];
  const exact = selectedRecord?.number === selected ? selectedRecord : undefined;
  const rows = exact ? pageRows.map((row) => row.number === exact.number ? exact : row) : pageRows;
  const outsidePage = current && exact && !rows.some((row) => row.number === exact.number);
  const canLoadOlder = !nextCursor && olderAvailable && !term && !pending;
  const canLoadMore = !!nextCursor || canLoadOlder;

  const loadMore = async () => {
    const scope = moreScope.current;
    if (busy || moreOperation.current || !scope || !current || !canLoadMore) return;
    const operation = Symbol();
    moreOperation.current = operation;
    const active = () => moreScope.current === scope;
    setBusy(true);
    setMoreFailureKey(undefined);
    try {
      if (nextCursor) {
        const page = await listMergePage(repository, new AbortController().signal, { cursor: nextCursor, q: term, limit: pageSize });
        if (!active()) return;
        setLoaded((previous) =>
          active() && previous?.key === key
            ? { key, rows: mergeRows(previous.rows, page.merges), nextCursor: page.nextCursor, olderAvailable: page.olderAvailable }
            : previous,
        );
      } else {
        await onLoadOlder();
        if (active()) setTick((value) => value + 1);
      }
    } catch {
      if (active()) setMoreFailureKey(key);
    } finally {
      if (moreOperation.current === operation) {
        moreOperation.current = undefined;
        if (moreScope.current) setBusy(false);
      }
    }
  };

  const move = (from: number, to: number) => {
    if (to < 0 || to >= rows.length) {
      if (to >= rows.length && canLoadMore) void loadMore();
      return;
    }
    const top = scrollTopForRow(to, scrollTop, viewportHeight);
    if (list.current) list.current.scrollTop = top;
    setScrollTop(top);
    setFocusRow({ index: to });
  };

  const onKeyDown = (event: React.KeyboardEvent, index: number) => {
    const target =
      event.key === 'ArrowDown' ? index + 1
      : event.key === 'ArrowUp' ? index - 1
      : event.key === 'PageDown' ? index + 8
      : event.key === 'PageUp' ? index - 8
      : event.key === 'Home' ? 0
      : event.key === 'End' ? rows.length - 1
      : undefined;
    if (target === undefined) return;
    event.preventDefault();
    move(index, Math.min(Math.max(target, 0), rows.length));
  };

  const fileCountFor = (number: number) => {
    const known = number === selected && fileCount !== undefined ? fileCount : counts.get(number);
    return known === undefined || known < 0 ? undefined : known;
  };
  const indexing = mergeProgress(rows);
  const { start, end } = visibleRange(scrollTop, viewportHeight, rows.length);
  const noRows = pending ? 'Looking for merged PRs…' : term ? 'No merged PRs match this search.' : 'No merged PRs are recorded for this repository.';

  return (
    <div className="merged-prs">
      {repository.status === 'browsable' && (
        <p role="status" className="merge-loading">
          {loadingMerges(repository.mergeProgress)}…
        </p>
      )}
      {pending && repository.status !== 'browsable' && rows.length > 0 && <ProgressBar {...indexing} label="Indexing merged PRs" />}
      {pending && waitingForGithub(repository.failureReason) && (
        <p role="status" className="merge-waiting">
          {waitingForGithub(repository.failureReason)}. Merged PRs resume importing automatically.
        </p>
      )}
      {outsidePage && (
        <p className="merge-loading" role="status">
          <strong>Viewing #{exact.number}</strong>{exact.title ? ` · ${exact.title}` : ''}
          {exact.status && unready(exact) ? ` · ${mergeNotes[exact.status]}` : ''}
        </p>
      )}
      <label className="sr-only" htmlFor={filterId}>
        Search merged PRs
      </label>
      <div className="sidebar-search"><Search size={14} aria-hidden="true" />
      <input
        id={filterId}
        type="search"
        value={query}
        placeholder="PR number, title or author"
        onChange={(event) => setQuery(event.target.value)}
      /></div>
      {!current && failed ? (
        <div className="unavailable" role="alert">
          <strong>Merged PRs are unavailable</strong>
          <p>The list could not be loaded.</p>
          <button type="button" onClick={() => setAttempt((value) => value + 1)}>Retry</button>
        </div>
      ) : !current ? (
        <Skeleton label="Loading merged PRs." rows={6} />
      ) : !rows.length ? (
        <p role="status">{noRows}</p>
      ) : (
        <div
          className="merge-scroll"
          ref={list}
          style={{ maxHeight: rows.length * mergeRowHeight }}
          onScroll={(event) => setScrollTop(event.currentTarget.scrollTop)}
        >
          <ul className="merge-list" aria-label="Merged PRs" style={{ height: rows.length * mergeRowHeight }}>
            {rows.slice(start, end).map((merge, offset) => {
              const index = start + offset;
              const status = merge.status && ((merge.status !== 'failed' && waitingForGithub(merge.reason)) || mergeNotes[merge.status]);
              const indexingStatus = indexNote(merge.index);
              const files = fileCountFor(merge.number);
              const details = [merge.mergedAt?.slice(0, 10), files === undefined ? undefined : plural(files, 'file')].filter(Boolean).join(' · ');
              const description = [merge.title, `#${merge.number}`, merge.author, details, status, indexingStatus, merge.reason, merge.index?.reason].filter(Boolean).join(' · ');
              return (
                <li
                  key={merge.number}
                  data-index={index}
                  aria-setsize={rows.length}
                  aria-posinset={index + 1}
                  className="merge-card-item"
                  style={{ top: index * mergeRowHeight, height: mergeRowHeight }}
                >
                  <button
                    type="button"
                    aria-pressed={merge.number === selected}
                    disabled={unready(merge)}
                    title={description}
                    onClick={() => onSelect(merge.number)}
                    onPointerEnter={() => startHover(merge.number)}
                    onFocus={() => startHover(merge.number)}
                    onPointerLeave={stopHover}
                    onBlur={stopHover}
                    onKeyDown={(event) => onKeyDown(event, index)}
                  >
                    <span className="merge-title">{merge.title || `PR #${merge.number}`}</span>
                    <span className="merge-byline">
                      <span className="merge-number">#{merge.number}</span>
                      {merge.author && <span className="merge-author">{merge.author}</span>}
                      {status && <span className={`merge-note merge-${merge.status}`} title={merge.reason ?? merge.label}>{status}</span>}
                    </span>
                    {(details || indexingStatus || (merge.status === 'failed' && merge.reason)) && (
                      <span className="merge-meta">
                        {details}
                        {indexingStatus && <span className={`merge-note merge-index-${merge.index?.status}`} title={merge.index?.reason}>{details && ' · '}{indexingStatus}</span>}
                        {merge.status === 'failed' && merge.reason && <span className="merge-reason">{details || indexingStatus ? ' · ' : ''}{merge.reason}</span>}
                      </span>
                    )}
                  </button>
                </li>
              );
            })}
          </ul>
        </div>
      )}
      {current && <div className="merge-footer">
        <p className="merge-count" role="status">
          {rows.length} merged PRs loaded{term ? ' for this search' : ''}
        </p>
        {moreFailureKey === key && <p className="merge-count merge-failed" role="alert">Could not load more merged PRs. Try again.</p>}
        {canLoadMore && (
          <button type="button" className="merge-more" disabled={busy} onClick={() => void loadMore()}>
            {busy ? 'Loading.' : nextCursor ? 'Load more' : 'Load older merges'}
            {!busy && <ChevronDown size={13} aria-hidden="true" />}
          </button>
        )}
      </div>}
    </div>
  );
}
