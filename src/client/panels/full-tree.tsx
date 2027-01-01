import { useEffect, useId, useRef, useState } from 'react';
import { ChevronDown, ChevronRight, ExternalLink, File, Folder } from 'lucide-react';
import { readTreePage, type RepositorySummary } from '../api.ts';
import { plural, statusLabels } from '../format.ts';
import { pinnedSourceUrl } from '../map-source.ts';
import { repositoryAccessCurrent } from '../repository-access.ts';
import { changeDescription, changeMarker, countChanges } from '../repository-tree.ts';
import { flattenTree, visibleRange, type LoadedLevel, type TreeRow } from '../virtual-rows.ts';
import type { ChangedPath } from '../../server/git/landed-changes.ts';

/** Height of one explorer row in pixels; rows are fixed height so only the visible ones are rendered. */
const defaultRowHeight = 28;
const viewportFallback = 600;

/**
 * Every folder of a revision as one scrolling list. A folder's entries are read only when it is opened, a page at a
 * time, and only the rows in view are rendered, so folders with many thousands of entries scroll smoothly.
 */
export function FullTree({
  repository,
  revision,
  label,
  files,
  selectedPath,
  onSelectPath,
}: {
  repository: RepositorySummary;
  revision: string;
  /** Accessible name of the tree. */
  label: string;
  files: readonly ChangedPath[];
  selectedPath?: string;
  onSelectPath: (path: string) => void;
}) {
  const [levels, setLevels] = useState<ReadonlyMap<string, LoadedLevel>>(new Map());
  const levelsRef = useRef<ReadonlyMap<string, LoadedLevel>>(new Map());
  const [failed, setFailed] = useState<ReadonlySet<string>>(new Set());
  const [open, setOpen] = useState<ReadonlySet<string>>(new Set());
  const [scroll, setScroll] = useState({ top: 0, height: viewportFallback });
  const [rowHeight, setRowHeight] = useState(defaultRowHeight);
  const [busy, setBusy] = useState<ReadonlySet<string>>(new Set());
  const pending = useRef(new Set<string>());
  const returnFocus = useRef<{ from: HTMLElement; to?: string } | undefined>(undefined);
  const viewport = useRef<HTMLDivElement>(null);
  const requests = useRef<AbortController | undefined>(undefined);

  const load = (directory: string, offset = 0, from?: HTMLElement) => {
    const controller = requests.current;
    const key = pageKey(directory, offset);
    const before = levelsRef.current.get(directory);
    if (!controller || controller.signal.aborted || pending.current.has(key) ||
        (offset === 0 ? before !== undefined : before?.nextOffset !== offset)) return;
    pending.current.add(key);
    setBusy((current) => new Set(current).add(key));
    // Keep an explicitly clicked retry available while it runs, especially for keyboard users.
    const active = () => requests.current === controller && !controller.signal.aborted;
    readTreePage(repository, revision, directory, offset, controller.signal)
      .then((level) => {
        if (!active()) return;
        const previous = levelsRef.current.get(directory);
        const entries = offset ? previous?.entries : [];
        if (!entries || (offset > 0 && previous?.nextOffset !== offset)) return;
        if (from && document.activeElement === from) returnFocus.current = { from, to: level.entries.find((entry) => entry.kind === 'directory' || entry.kind === 'file')?.path };
        const next = new Map(levelsRef.current);
        next.set(directory, { entries: [...entries, ...level.entries], omitted: level.omitted, nextOffset: level.nextOffset });
        levelsRef.current = next;
        setLevels(next);
        setFailed((current) => { const next = new Set(current); next.delete(key); return next; });
      })
      .catch(() => {
        if (active()) setFailed((current) => new Set(current).add(key));
      })
      .finally(() => {
        if (!active()) return;
        pending.current.delete(key);
        setBusy((current) => { const next = new Set(current); next.delete(key); return next; });
      });
  };

  useEffect(() => {
    const controller = new AbortController();
    requests.current = controller;
    pending.current.clear();
    setBusy(new Set());
    load('');
    return () => {
      controller.abort();
      if (requests.current === controller) requests.current = undefined;
    };
  }, []);
  useEffect(() => {
    const intent = returnFocus.current;
    returnFocus.current = undefined;
    if (!intent || (document.activeElement !== document.body && document.activeElement !== intent.from)) return;
    const target = [...(viewport.current?.querySelectorAll<HTMLElement>('button[data-path], a[data-path]') ?? [])]
      .find((row) => row.dataset.path === intent.to);
    (target ?? viewport.current)?.focus();
  }, [levels]);

  const toggle = (path: string) => {
    if (!open.has(path) && !levels.has(path) && !failed.has(pageKey(path, 0))) load(path);
    setOpen((current) => {
      const next = new Set(current);
      if (!next.delete(path)) next.add(path);
      return next;
    });
  };

  useEffect(() => {
    const element = viewport.current;
    if (!element) return;
    const measure = () => {
      setRowHeight(parseFloat(getComputedStyle(element).getPropertyValue('--tree-row-size')) || defaultRowHeight);
      setScroll({ top: element.scrollTop, height: element.clientHeight || viewportFallback });
    };
    measure();
    const observer = typeof ResizeObserver === 'function' ? new ResizeObserver(measure) : undefined;
    observer?.observe(element);
    return () => observer?.disconnect();
  }, []);

  const rows = flattenTree(levels, open);
  const { start, end } = visibleRange(scroll.top, scroll.height, rowHeight, rows.length);

  // Keep the selected file in view when it is chosen elsewhere, such as on the map.
  useEffect(() => {
    const element = viewport.current;
    const index = rows.findIndex((row) => row.kind === 'entry' && row.entry.path === selectedPath);
    if (!element || index < 0) return;
    const top = index * rowHeight;
    if (top < element.scrollTop || top + rowHeight > element.scrollTop + element.clientHeight) element.scrollTop = Math.max(0, top - rowHeight * 2);
  }, [selectedPath]);

  return (
    <div
      ref={viewport}
      className="explorer-viewport"
      tabIndex={-1}
      onScroll={(event) => setScroll({ top: event.currentTarget.scrollTop, height: event.currentTarget.clientHeight || viewportFallback })}
    >
      <ul className="explorer-tree" aria-label={label} style={{ height: rows.length * rowHeight }}>
        {rows.slice(start, end).map((row, index) => (
          <Row
            key={rowKey(row)}
            row={row}
            rowHeight={rowHeight}
            top={(start + index) * rowHeight}
            files={files}
            failed={row.kind !== 'entry' && failed.has(pageKey(row.directory, row.kind === 'more' ? row.offset : 0))}
            busy={row.kind !== 'entry' && busy.has(pageKey(row.directory, row.kind === 'more' ? row.offset : 0))}
            sourceUrl={row.kind === 'entry' && row.entry.kind === 'file' ? pinnedSourceUrl(repository, revision, row.entry.path) : undefined}
            selectedPath={selectedPath}
            onOpenSource={(url) => {
              if (repositoryAccessCurrent(repository)) window.open(url, '_blank', 'noopener,noreferrer');
            }}
            onToggle={toggle}
            onMore={load}
            onSelectPath={onSelectPath}
          />
        ))}
      </ul>
    </div>
  );
}

const pageKey = (directory: string, offset: number) => JSON.stringify([directory, offset]);
const rowKey = (row: TreeRow) => row.kind === 'entry' ? JSON.stringify(['entry', row.entry.path]) : pageKey(row.directory, row.kind === 'more' ? row.offset : 0);

function Row({
  row,
  rowHeight,
  top,
  files,
  failed,
  busy,
  sourceUrl,
  selectedPath,
  onOpenSource,
  onToggle,
  onMore,
  onSelectPath,
}: {
  row: TreeRow;
  rowHeight: number;
  top: number;
  files: readonly ChangedPath[];
  failed: boolean;
  busy: boolean;
  sourceUrl?: string;
  selectedPath?: string;
  onOpenSource: (url: string) => void;
  onToggle: (path: string) => void;
  onMore: (directory: string, offset: number, from?: HTMLElement) => void;
  onSelectPath: (path: string) => void;
}) {
  const remainingId = useId();
  const style = { top, height: rowHeight, paddingLeft: `min(${row.depth * 0.875}rem, 30%)` };
  if (row.kind === 'loading' || row.kind === 'more') {
    const initial = row.kind === 'loading';
    const offset = initial ? 0 : row.offset;
    const location = row.directory || 'repository files';
    const remaining = row.kind === 'more' && Number.isSafeInteger(row.omitted) && row.omitted > 0
      ? row.omitted : undefined;
    const remainingLabel = remaining === undefined ? undefined : remaining + (remaining === 1 ? ' entry remaining' : ' entries remaining');
    return (
      <li className="explorer-row explorer-load-state" style={style}>
        {initial && !failed ? <span role="status">Reading folder...</span> : <>
          {failed && <span role="status">{busy ? 'Reading...' : 'Could not read folder'}</span>}
          <button type="button" className="explorer-more" aria-disabled={busy}
            aria-label={failed ? (initial ? 'Retry reading ' + location : 'Retry loading more entries in ' + location) : 'Show more entries in ' + location}
            aria-describedby={remaining ? remainingId : undefined}
            onClick={(event) => { if (!busy) onMore(row.directory, offset, event.currentTarget); }}>
            {failed ? 'Retry' : busy ? 'Reading...' : remaining ? 'More' : 'Show more entries'}
          </button>
          {remainingLabel && <>
            <span className="explorer-remaining" aria-hidden="true" title={remainingLabel}>{remaining} more</span>
            <span className="sr-only" id={remainingId}>{remainingLabel}</span>
          </>}
        </>}
      </li>
    );
  }
  const { entry, expanded } = row;
  if (entry.kind === 'directory') {
    const counts = countChanges(files, entry.path);
    const marker = changeMarker(counts);
    return (
      <li className="explorer-row" style={style}>
        <button
          type="button"
          className="explorer-toggle"
          data-path={entry.path}
          aria-expanded={expanded}
          title={`${plural(entry.fileCount, 'file')}${marker ? `, ${changeDescription(counts)}` : ''}`}
          onClick={() => onToggle(entry.path)}
        >
          {expanded ? <ChevronDown size={14} aria-hidden="true" /> : <ChevronRight size={14} aria-hidden="true" />}
          <Folder size={14} aria-hidden="true" />
          <span className="explorer-name">{entry.name}</span>
          {marker && <span className="tree-marker"> {marker}</span>}
        </button>
      </li>
    );
  }
  const changed = files.find((file) => file.path === entry.path);
  return (
    <li className="explorer-row" style={style}>
      {changed ? (
        <button
          type="button"
          className={`explorer-file${entry.path === selectedPath ? ' is-selected' : ''}`}
          data-path={entry.path}
          aria-pressed={entry.path === selectedPath}
          title={entry.path}
          onClick={() => onSelectPath(entry.path)}
        >
          <File size={14} aria-hidden="true" />
          <span className="explorer-name">{entry.name}</span>
          <span className={`status-dot status-${changed.status}`} role="img" aria-label={statusLabels[changed.status]} />
        </button>
      ) : sourceUrl ? (
        <button type="button" className="explorer-file" data-path={entry.path} title={entry.path}
          aria-label={'Open source for ' + entry.path + ' on GitHub (new tab)'} onClick={() => onOpenSource(sourceUrl)}>
          <File size={14} aria-hidden="true" />
          <span className="explorer-name">{entry.name}</span>
          <ExternalLink size={12} aria-hidden="true" />
        </button>
      ) : (
        <span className="explorer-folder" data-path={entry.path} title={entry.path}>
          <File size={14} aria-hidden="true" />
          <span className="explorer-name">{entry.name}</span>
        </span>
      )}
    </li>
  );
}
