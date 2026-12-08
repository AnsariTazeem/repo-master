import { useEffect, useId, useRef, useState } from 'react';
import { type MergeInventory, type MergeRecord, type RepositorySummary } from '../api.ts';
import { scrollRowIntoView } from '../file-graph.ts';
import { buildExplorerRows, filterExplorerRows } from '../workspace-panels.ts';
import { type Loadable } from '../hooks.ts';
import { statusLabels } from '../format.ts';

export function Explorer({
  repository,
  merge,
  inventory,
  selectedPath,
  onSelectPath,
}: {
  repository?: RepositorySummary;
  merge?: MergeRecord;
  inventory?: Loadable<MergeInventory>;
  selectedPath?: string;
  onSelectPath: (path: string) => void;
}) {
  const [query, setQuery] = useState('');
  const filterId = useId();
  const files = inventory?.state === 'ready' && inventory.value.state === 'available' ? inventory.value.files : undefined;
  const list = useRef<HTMLUListElement>(null);
  useEffect(() => {
    scrollRowIntoView(list.current?.querySelectorAll<HTMLElement>('[data-path]') ?? [], selectedPath);
  }, [selectedPath]);

  if (!repository || !merge) return <p>Select a merged PR to browse its landed files.</p>;
  if (!inventory || inventory.state === 'loading') return <p role="status">Reading the changed paths…</p>;
  if (!files) return <p role="status">The file tree is unavailable because the comparison for this merge is unavailable.</p>;
  if (!files.length) return <p role="status">The pinned revisions have identical trees.</p>;

  const rows = filterExplorerRows(buildExplorerRows(repository.name, files), query);
  return (
    <div className="explorer">
      <label className="filter" htmlFor={filterId}>
        Search files
      </label>
      <input
        id={filterId}
        type="search"
        value={query}
        placeholder="Folder or file name"
        onChange={(event) => setQuery(event.target.value)}
      />
      {!rows.length ? (
        <p role="status">No landed files match this search.</p>
      ) : (
        <ul className="explorer-tree" ref={list} aria-label={`Landed files in PR #${merge.number}`}>
          {rows.map((row) => (
            <li key={row.id} style={{ paddingLeft: `${row.depth * 0.875}rem` }}>
              {row.kind === 'directory' ? (
                <span className="explorer-folder" data-path={row.path}>
                  {row.label}
                </span>
              ) : (
                <button
                  type="button"
                  className={`explorer-file${row.path === selectedPath ? ' is-selected' : ''}`}
                  data-path={row.path}
                  aria-pressed={row.path === selectedPath}
                  title={row.path}
                  onClick={() => onSelectPath(row.path)}
                >
                  <span className={`status status-${row.status}`} aria-label={statusLabels[row.status!]}>
                    {row.status}
                  </span>{' '}
                  {row.label}
                </button>
              )}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
