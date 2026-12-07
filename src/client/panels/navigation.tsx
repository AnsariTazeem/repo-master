import { useEffect, useId, useRef, useState } from 'react';
import {
  type MergeInventory,
  type MergeRecord,
  type RepositorySummary,
} from '../api.ts';
import { scrollRowIntoView } from '../file-graph.ts';
import { buildExplorerRows, filterExplorerRows, filterMerges } from '../workspace-panels.ts';
import { type Loadable } from '../hooks.ts';
import { indexNote } from '../indexing.ts';
import { statusLabels, shortRevision, isPending } from '../format.ts';

const unready = (merge: MergeRecord) =>
  merge.status === 'queued' || merge.status === 'importing' || merge.status === 'failed';

const mergeNotes: Partial<Record<NonNullable<MergeRecord['status']>, string>> = {
  queued: 'Queued',
  importing: 'Importing…',
  failed: 'Import failed',
  partial: 'Submitted patch',
};

export function MergedPrs({
  merges,
  repository,
  selected,
  onSelect,
}: {
  merges: Loadable<MergeRecord[]> | undefined;
  repository?: RepositorySummary;
  selected?: number;
  onSelect: (merge: number) => void;
}) {
  const [query, setQuery] = useState('');
  const filterId = useId();
  let body;
  if (!merges || merges.state === 'loading') body = <p role="status">Loading merged PRs…</p>;
  else if (merges.state === 'error') body = <p role="status">Merged PRs are unavailable.</p>;
  else if (!merges.value.length) {
    body = isPending(repository?.status) ? (
      <p role="status">Looking for merged PRs…</p>
    ) : (
      <p>No merged PRs are recorded for this repository.</p>
    );
  }
  else {
    const visible = filterMerges(merges.value, query);
    body = (
      <>
        <label className="filter" htmlFor={filterId}>
          Filter merged PRs
        </label>
        <input
          id={filterId}
          type="search"
          value={query}
          placeholder="PR number or revision"
          onChange={(event) => setQuery(event.target.value)}
        />
        {!visible.length ? (
          <p role="status">No merged PRs match this filter.</p>
        ) : (
          <ul className="merge-list">
            {visible.map((merge) => (
              <li key={merge.number}>
                <button
                  type="button"
                  aria-pressed={merge.number === selected}
                  disabled={unready(merge)}
                  onClick={() => onSelect(merge.number)}
                >
                  <span className="merge-number">#{merge.number}</span>
                  {!unready(merge) && (
                    <span className="merge-range">
                      {shortRevision(merge.before)} → {shortRevision(merge.landed)}
                    </span>
                  )}
                  {merge.status && mergeNotes[merge.status] && (
                    <span className={`merge-note merge-${merge.status}`} title={merge.reason ?? merge.label}>
                      {mergeNotes[merge.status]}
                    </span>
                  )}
                  {indexNote(merge.index) && (
                    <span className={`merge-note merge-index-${merge.index?.status}`} title={merge.index?.reason}>
                      {indexNote(merge.index)}
                    </span>
                  )}
                  {merge.status === 'failed' && merge.reason && <span className="merge-reason">{merge.reason}</span>}
                </button>
              </li>
            ))}
          </ul>
        )}
      </>
    );
  }

  return (
    <div className="merged-prs">
      {repository && isPending(repository.status) && merges?.state === 'ready' && !!merges.value.length && (
        <p role="status">Importing merged PRs…</p>
      )}
      {body}
    </div>
  );
}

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
