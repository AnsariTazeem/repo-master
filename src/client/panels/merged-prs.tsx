import { useEffect, useId, useRef, useState, type CSSProperties } from 'react';
import { listMergePage, readInventory, type MergeRecord, type RepositorySummary } from '../api.ts';
import { isPending, plural, shortRevision } from '../format.ts';
import { indexNote } from '../indexing.ts';
import { isInside } from '../map-scene.ts';
import { mergeProgress, waitingForGithub } from '../state-view.ts';
import { ProgressBar, Skeleton } from './states.tsx';
import { mergeRowHeight, mergeRows, mergesNeedingCounts, scrollTopForRow, visibleRange } from '../merge-list.ts';

const countable = (merge: MergeRecord) => merge.status === undefined || merge.status === 'ready' || merge.status === 'partial';
const unready = (merge: MergeRecord) => merge.status === 'queued' || merge.status === 'importing' || merge.status === 'failed';

const mergeNotes: Record<NonNullable<MergeRecord['status']>, string> = {
  queued: 'Queued',
  importing: 'Importing…',
  failed: 'Import failed',
  partial: 'Submitted patch',
  ready: 'Ready',
};

const pageSize = 50;
const searchDelayMs = 250;
const viewportHeight = 600;
const maxStaggered = 10;
const staggerMs = 30;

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
  onSelect,
  onLoadOlder,
  fileCount,
  focus,
  onClearFocus,
}: {
  /** Folder or file the list is narrowed to: only merges that changed something inside it are listed. */
  focus?: string;
  onClearFocus?: () => void;
  repository?: RepositorySummary;
  selected?: number;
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
  const [attempt, setAttempt] = useState(0);
  const [scrollTop, setScrollTop] = useState(0);
  const filterId = useId();
  const list = useRef<HTMLDivElement>(null);
  const [focusRow, setFocusRow] = useState<{ index: number }>();
  const [counts, setCounts] = useState<ReadonlyMap<number, number>>(new Map());
  const key = `${repository?.id}:${term}:${attempt}`;
  const pending = isPending(repository?.status);
  const current = loaded?.key === key ? loaded : undefined;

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

  // File counts for the cards on screen, read one merge at a time.
  const windowStart = visibleRange(scrollTop, viewportHeight, current?.rows.length ?? 0);
  const wanted = current ? mergesNeedingCounts(current.rows, windowStart.start, windowStart.end, counts) : [];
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

  // Merges that touch the focus, found by reading each loaded merge's changed paths one at a time.
  const [touching, setTouching] = useState<ReadonlyMap<number, boolean>>(new Map());
  useEffect(() => setTouching(new Map()), [repository?.id, focus]);
  const nextTouch = focus && current ? current.rows.find((merge) => countable(merge) && !touching.has(merge.number))?.number : undefined;
  useEffect(() => {
    if (!repository || !focus || nextTouch === undefined) return;
    const request = new AbortController();
    readInventory(repository, nextTouch, request.signal)
      .then((inventory) => {
        const hit = inventory.state === 'available' && inventory.files.some((file) => isInside(file.path, focus));
        setTouching((previous) => new Map(previous).set(nextTouch, hit));
      })
      .catch(() => !request.signal.aborted && setTouching((previous) => new Map(previous).set(nextTouch, false)));
    return () => request.abort();
  }, [repository?.id, focus, nextTouch]);

  useEffect(() => {
    if (focusRow) list.current?.querySelector<HTMLElement>(`[data-index="${focusRow.index}"] button`)?.focus();
  }, [focusRow]);

  if (!repository || (!current && !failed)) return <div className="merged-prs"><Skeleton label="Loading merged PRs…" rows={6} /></div>;
  if (!current) {
    return (
      <div className="merged-prs">
        <div className="unavailable" role="alert">
          <strong>Merged PRs are unavailable</strong>
          <p>The list could not be loaded.</p>
          <button type="button" onClick={() => setAttempt((value) => value + 1)}>
            Retry
          </button>
        </div>
      </div>
    );
  }

  const { nextCursor, olderAvailable } = current;
  const rows = focus ? current.rows.filter((merge) => touching.get(merge.number)) : current.rows;
  const checking = focus ? current.rows.filter((merge) => countable(merge) && !touching.has(merge.number)).length : 0;
  const canLoadOlder = !nextCursor && olderAvailable && !term && !pending;
  const canLoadMore = !!nextCursor || canLoadOlder;

  const loadMore = async () => {
    if (busy) return;
    setBusy(true);
    try {
      if (nextCursor) {
        const page = await listMergePage(repository, new AbortController().signal, { cursor: nextCursor, q: term, limit: pageSize });
        setLoaded((previous) =>
          previous?.key === key
            ? { key, rows: mergeRows(previous.rows, page.merges), nextCursor: page.nextCursor, olderAvailable: page.olderAvailable }
            : previous,
        );
      } else {
        await onLoadOlder();
        setTick((value) => value + 1);
      }
    } catch {
      setFailed(rows.length === 0);
    } finally {
      setBusy(false);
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
  const noRows = focus ? (checking ? 'Looking for merges that touch this focus…' : 'No loaded merge touches this focus. Load more merges to look further.') : pending ? 'Looking for merged PRs…' : term ? 'No merged PRs match this search.' : 'No merged PRs are recorded for this repository.';

  return (
    <div className="merged-prs">
      {pending && rows.length > 0 && <ProgressBar {...indexing} label="Indexing merged PRs" />}
      {pending && waitingForGithub(repository.failureReason) && (
        <p role="status" className="merge-waiting">
          {waitingForGithub(repository.failureReason)}. Merged PRs resume importing automatically.
        </p>
      )}
      {focus && (
        <p className="merge-focus" role="status">
          <span>Merges touching <code>{focus}</code></span>
          {onClearFocus && (
            <button type="button" onClick={onClearFocus}>
              Show all merges
            </button>
          )}
          {checking > 0 && <span className="impact-note"> Checking {plural(checking, 'merge')}…</span>}
        </p>
      )}
      <label className="filter" htmlFor={filterId}>
        Search merged PRs
      </label>
      <input
        id={filterId}
        type="search"
        value={query}
        placeholder="PR number, title or author"
        onChange={(event) => setQuery(event.target.value)}
      />
      {!rows.length ? (
        <p role="status">{noRows}</p>
      ) : (
        <div
          className="merge-scroll"
          ref={list}
          style={{ height: Math.min(viewportHeight, rows.length * mergeRowHeight) }}
          onScroll={(event) => setScrollTop(event.currentTarget.scrollTop)}
        >
          <ul className="merge-list" aria-label="Merged PRs" style={{ height: rows.length * mergeRowHeight }}>
            {rows.slice(start, end).map((merge, offset) => {
              const index = start + offset;
              return (
                <li
                  key={merge.number}
                  data-index={index}
                  aria-setsize={rows.length}
                  aria-posinset={index + 1}
                  className="merge-card-item"
                  style={{ top: index * mergeRowHeight, height: mergeRowHeight, '--reveal': `${Math.min(offset, maxStaggered) * staggerMs}ms` } as CSSProperties}
                >
                  <button
                    type="button"
                    aria-pressed={merge.number === selected}
                    disabled={unready(merge)}
                    onClick={() => onSelect(merge.number)}
                    onKeyDown={(event) => onKeyDown(event, index)}
                  >
                    <span className="merge-title">
                      <span className="merge-number">#{merge.number}</span> {merge.title ?? ''}
                    </span>
                    <span className="merge-meta">
                      {[merge.author, merge.mergedAt?.slice(0, 10), fileCountFor(merge.number) !== undefined ? plural(fileCountFor(merge.number)!, 'file') : undefined].filter(Boolean).join(' · ')}
                      {merge.status && (
                        <span className={`merge-note merge-${merge.status}`} title={merge.reason ?? merge.label}>
                          {' · '}
                          {(merge.status !== 'failed' && waitingForGithub(merge.reason)) || mergeNotes[merge.status]}
                        </span>
                      )}
                      {indexNote(merge.index) && (
                        <span className={`merge-note merge-index-${merge.index?.status}`} title={merge.index?.reason}>
                          {' · '}
                          {indexNote(merge.index)}
                        </span>
                      )}
                    </span>
                    {!unready(merge) && (
                      <span className="merge-range">
                        {shortRevision(merge.before)} → {shortRevision(merge.landed)}
                      </span>
                    )}
                    {merge.status === 'failed' && merge.reason && <span className="merge-reason">{merge.reason}</span>}
                  </button>
                </li>
              );
            })}
          </ul>
        </div>
      )}
      {canLoadMore && (
        <button type="button" className="merge-more" disabled={busy} onClick={() => void loadMore()}>
          {busy ? 'Loading…' : nextCursor ? 'Load more' : 'Load older merges'}
        </button>
      )}
      <p className="merge-count" role="status">
        {rows.length} merged PRs loaded{term ? ' for this search' : ''}
      </p>
    </div>
  );
}
