import { useEffect, useRef, useState } from 'react';
import { ChevronDown, ChevronRight, File, Folder } from 'lucide-react';
import { readTreePage, type RepositorySummary } from '../api.ts';
import { plural, statusLabels } from '../format.ts';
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
  const [failed, setFailed] = useState<ReadonlySet<string>>(new Set());
  const [open, setOpen] = useState<ReadonlySet<string>>(new Set());
  const [scroll, setScroll] = useState({ top: 0, height: viewportFallback });
  const [rowHeight, setRowHeight] = useState(defaultRowHeight);
  const pending = useRef(new Set<string>());
  const viewport = useRef<HTMLDivElement>(null);
  const requests = useRef(new AbortController());
  useEffect(() => () => requests.current.abort(), []);

  const load = (directory: string, offset = 0) => {
    const key = `${directory}\0${offset}`;
    if (pending.current.has(key)) return;
    pending.current.add(key);
    readTreePage(repository, revision, directory, offset, requests.current.signal)
      .then((level) =>
        setLevels((current) => {
          const next = new Map(current);
          const before = offset ? (current.get(directory)?.entries ?? []) : [];
          next.set(directory, { entries: [...before, ...level.entries], nextOffset: level.nextOffset });
          return next;
        }),
      )
      .catch(() => {
        if (!requests.current.signal.aborted) setFailed((current) => new Set(current).add(directory));
      })
      .finally(() => pending.current.delete(key));
  };
  useEffect(() => load(''), []);

  const toggle = (path: string) => {
    if (!open.has(path) && !levels.has(path)) load(path);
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

  if (failed.has('')) return <p role="status">This folder could not be read.</p>;
  return (
    <div
      ref={viewport}
      className="explorer-viewport"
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
            failed={row.kind === 'loading' && failed.has(row.directory)}
            selectedPath={selectedPath}
            onToggle={toggle}
            onMore={load}
            onSelectPath={onSelectPath}
          />
        ))}
      </ul>
    </div>
  );
}

const rowKey = (row: TreeRow) => (row.kind === 'entry' ? row.entry.path : `${row.kind}:${row.directory}`);

function Row({
  row,
  rowHeight,
  top,
  files,
  failed,
  selectedPath,
  onToggle,
  onMore,
  onSelectPath,
}: {
  row: TreeRow;
  rowHeight: number;
  top: number;
  files: readonly ChangedPath[];
  failed: boolean;
  selectedPath?: string;
  onToggle: (path: string) => void;
  onMore: (directory: string, offset: number) => void;
  onSelectPath: (path: string) => void;
}) {
  const style = { top, height: rowHeight, paddingLeft: `min(${row.depth * 0.875}rem, 30%)` };
  if (row.kind === 'loading') {
    return (
      <li className="explorer-row" style={style} role="status">
        {failed ? 'This folder could not be read.' : 'Reading folder…'}
      </li>
    );
  }
  if (row.kind === 'more') {
    return (
      <li className="explorer-row" style={style}>
        <button type="button" className="explorer-more" onClick={() => onMore(row.directory, row.offset)}>
          Show more entries
        </button>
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
      ) : (
        <span className="explorer-folder" data-path={entry.path} title={entry.path}>
          <File size={14} aria-hidden="true" />
          <span className="explorer-name">{entry.name}</span>
        </span>
      )}
    </li>
  );
}
