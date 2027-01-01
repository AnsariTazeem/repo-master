import { useEffect, useId, useRef } from 'react';
import { ArrowLeft, File, Folder, GitBranch, GitPullRequest, Search } from 'lucide-react';
import '../sidebar.css';
import { type MergeInventory, type MergeRecord, type RepositorySummary } from '../api.ts';
import { scrollRowIntoView } from '../file-graph.ts';
import { buildExplorerRows, filterExplorerRows } from '../workspace-panels.ts';
import { type Loadable } from '../hooks.ts';
import { statusLabels } from '../format.ts';
import { explorerHeading, shortHead } from '../explorer-source.ts';
import { repositoryBranchDisplay } from '../repository-branch.ts';
import { FullTree } from './full-tree.tsx';
import { Skeleton } from './states.tsx';
import { useWorkspace, workspaceStore } from '../store.ts';

/** Leaves the selected merged PR and returns to the whole-repository view. */
export function BackToRepository({ className = 'back-to-repository' }: { className?: string }) {
  return (
    <button type="button" className={className} aria-keyshortcuts="Escape" onClick={() => workspaceStore().getState().backToRepository()}>
      <ArrowLeft size={14} aria-hidden="true" /> Back to repository
    </button>
  );
}

export function Explorer({
  repository,
  merge,
  inventory,
  head,
  onRetry,
  selectedPath,
  onSelectPath,
}: {
  repository?: RepositorySummary;
  merge?: MergeRecord;
  inventory?: Loadable<MergeInventory>;
  /** Default branch head, read while no PR is selected. */
  head?: Loadable<string | undefined>;
  /** Reloads the repository tree after a failed read. */
  onRetry?: () => void;
  selectedPath?: string;
  onSelectPath: (path: string) => void;
}) {
  const query = useWorkspace((state) => state.explorerQuery);
  const mode = useWorkspace((state) => state.explorerMode);
  const { setExplorerQuery: setQuery, setExplorerMode: setMode } = workspaceStore().getState();
  const filterId = useId();
  const files = inventory?.state === 'ready' && inventory.value.state === 'available' ? inventory.value.files : undefined;
  const list = useRef<HTMLUListElement>(null);
  useEffect(() => {
    scrollRowIntoView(list.current?.querySelectorAll<HTMLElement>('[data-path]') ?? [], selectedPath);
  }, [selectedPath]);

  if (!repository) return <p role="status">Choose a repository from the start page to browse its files.</p>;
  if (!merge) {
    if (!head || head.state === 'loading') return <Skeleton label="Reading the repository tree…" rows={6} />;
    if (head.state === 'error') {
      return (
        <div className="unavailable" role="alert">
          <strong>The repository tree could not be loaded</strong>
          <p>Something went wrong while reading the files.</p>
          {onRetry && (
            <button type="button" onClick={onRetry}>
              Retry
            </button>
          )}
        </div>
      );
    }
    if (!head.value) {
      return (
        <p role="status">
          The repository tree is not available yet. It appears once the import has recorded merged pull requests; wait for the import to
          finish or choose another repository.
        </p>
      );
    }
    const branch = repositoryBranchDisplay(repository);
    const heading = explorerHeading({ branch: branch.label, head: head.value });
    const description = branch.description + '; recorded revision ' + head.value;
    return (
      <div className="explorer">
        <h3 className="explorer-heading explorer-branch-heading" aria-label={description} title={description}>
          <GitBranch size={14} aria-hidden="true" /><span className="branch-name">{branch.label}</span>
          <code className="explorer-revision" title={head.value}>Recorded {shortHead(head.value)}</code>
        </h3>
        <FullTree key={head.value} repository={repository} revision={head.value} label={`Files at ${heading}`} files={[]} onSelectPath={onSelectPath} />
        <p className="explorer-hint">Open a merged PR to see its changed files.</p>
      </div>
    );
  }
  if (!inventory || inventory.state === 'loading') return <Skeleton label="Reading the changed paths…" rows={6} />;
  if (!files) return <p role="status">The file tree is unavailable because the comparison for this merge is unavailable.</p>;
  const heading = explorerHeading({ merge: merge.number, branch: repositoryBranchDisplay(repository).label, landed: merge.landed, submitted: merge.basis === 'submitted-patch' });
  const modes = (
    <>
    <div className="explorer-head">
      <h3 className="explorer-heading" aria-label={heading} title={heading}><GitPullRequest size={14} aria-hidden="true" />PR #{merge.number}</h3>
      <BackToRepository />
    </div>
    <div className="explorer-mode" role="group" aria-label="Files shown">
      <button type="button" aria-pressed={mode === 'changed'} onClick={() => setMode('changed')}>Changed files</button>
      <button type="button" aria-pressed={mode === 'all'} onClick={() => setMode('all')}>All files</button>
    </div>
    </>
  );
  if (mode === 'all') {
    return (
      <div className="explorer">
        {modes}
        <FullTree key={merge.landed} repository={repository} revision={merge.landed} label={`All files at PR #${merge.number}`} files={files} selectedPath={selectedPath} onSelectPath={onSelectPath} />
      </div>
    );
  }
  if (!files.length) {
    return (
      <div className="explorer">
        {modes}
        <p role="status">The pinned revisions have identical trees.</p>
      </div>
    );
  }
  const rows = filterExplorerRows(buildExplorerRows(repository.name, files), query);
  return (
    <div className="explorer">
      {modes}
      <label className="sr-only" htmlFor={filterId}>
        Search files
      </label>
      <div className="sidebar-search"><Search size={14} aria-hidden="true" />
      <input
        id={filterId}
        type="search"
        value={query}
        placeholder="Folder or file name"
        onChange={(event) => setQuery(event.target.value)}
      /></div>
      {!rows.length ? (
        <p role="status">No changed files match this search.</p>
      ) : (
        <ul className="explorer-tree" ref={list} aria-label={`${merge.basis === 'submitted-patch' ? 'Submitted' : 'Landed'} files in PR #${merge.number}`}>
          {rows.map((row) => (
            <li key={row.id} style={{ paddingLeft: `min(${row.depth * 0.875}rem, 30%)` }}>
              {row.kind === 'directory' ? (
                <span className="explorer-folder" data-path={row.path} title={row.path}>
                  <Folder size={14} aria-hidden="true" />
                  <span className="explorer-name">{row.label}</span>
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
                  <File size={14} aria-hidden="true" />
                  <span className="explorer-name">{row.label}</span>
                  <span className={`status-dot status-${row.status}`} role="img" aria-label={statusLabels[row.status!]} />
                </button>
              )}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
