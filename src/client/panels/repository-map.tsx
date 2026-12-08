import { readTree, type MergeRecord, type RepositorySummary, type TreeEntry } from '../api.ts';
import { useLoad } from '../hooks.ts';
import { plural, statusLabels } from '../format.ts';
import {
  blockWeight,
  breadcrumbs,
  changeDescription,
  changeMarker,
  countChanges,
  formatBytes,
} from '../repository-tree.ts';
import type { ChangedPath } from '../../server/git/landed-changes.ts';
import { Skeleton } from './states.tsx';

/** The whole repository at the landed revision: folders as blocks sized by file count, with changed areas marked. */
export function RepositoryMap({
  repository,
  merge,
  files,
  directory,
  onOpenDirectory,
  selectedPath,
  onSelectPath,
}: {
  repository: RepositorySummary;
  merge: MergeRecord;
  files: readonly ChangedPath[];
  directory: string;
  onOpenDirectory: (path: string) => void;
  selectedPath?: string;
  onSelectPath: (path: string) => void;
}) {
  const tree = useLoad(
    (signal) => readTree(repository, merge.landed, directory, signal),
    `tree:${repository.id}:${merge.landed}:${directory}`,
  );
  const crumbs = breadcrumbs(repository.name, directory);

  let body;
  if (!tree || tree.state === 'loading') body = <Skeleton label="Reading the repository tree…" rows={5} />;
  else if (tree.state === 'error') {
    body = (
      <div className="unavailable" role="status">
        <strong>Repository tree unavailable</strong>
        <p>The tree of the landed revision could not be read from the local Git data.</p>
      </div>
    );
  } else if (!tree.value.entries.length) body = <p role="status">This folder is empty.</p>;
  else {
    const { entries, omitted } = tree.value;
    const largest = Math.max(...entries.map((entry) => entry.fileCount));
    body = (
      <>
        <ul className="tree-blocks" aria-label={`Contents of ${directory || repository.name}`}>
          {entries.map((entry) => (
            <li
              key={entry.path}
              className={`tree-block-item tree-${entry.kind}`}
              style={{ flexGrow: blockWeight(entry.fileCount, largest) }}
            >
              <TreeBlock
                entry={entry}
                files={files}
                selected={entry.path === selectedPath}
                onOpenDirectory={onOpenDirectory}
                onSelectPath={onSelectPath}
              />
            </li>
          ))}
        </ul>
        {omitted > 0 && <p className="tree-omitted" role="status">{plural(omitted, 'more entry')} not shown in this folder.</p>}
      </>
    );
  }

  return (
    <div className="repository-map">
      <nav aria-label="Folder path">
        <ol className="breadcrumb">
          {crumbs.map((crumb, index) => (
            <li key={crumb.path}>
              {index === crumbs.length - 1 ? (
                <span aria-current="page">{crumb.label}</span>
              ) : (
                <button type="button" onClick={() => onOpenDirectory(crumb.path)}>
                  {crumb.label}
                </button>
              )}
            </li>
          ))}
        </ol>
      </nav>
      {body}
    </div>
  );
}

function TreeBlock({
  entry,
  files,
  selected,
  onOpenDirectory,
  onSelectPath,
}: {
  entry: TreeEntry;
  files: readonly ChangedPath[];
  selected: boolean;
  onOpenDirectory: (path: string) => void;
  onSelectPath: (path: string) => void;
}) {
  if (entry.kind === 'directory') {
    const counts = countChanges(files, entry.path);
    const marker = changeMarker(counts);
    return (
      <button
        type="button"
        className={`tree-block${marker ? ' has-changes' : ''}`}
        data-path={entry.path}
        data-changed={marker ? 'true' : undefined}
        onClick={() => onOpenDirectory(entry.path)}
        aria-label={`${entry.name}, folder, ${plural(entry.fileCount, 'file')}${marker ? `, ${changeDescription(counts)}` : ''}`}
      >
        <span className="tree-name">{entry.name}/</span>
        <span className="tree-meta">
          {plural(entry.fileCount, 'file')} · {formatBytes(entry.size)}
        </span>
        {marker && <span className="tree-marker">{marker}</span>}
      </button>
    );
  }

  const changed = files.find((file) => file.path === entry.path);
  if (!changed) {
    return (
      <span className="tree-block tree-static" data-path={entry.path}>
        <span className="tree-name">{entry.name}</span>
        <span className="tree-meta">{formatBytes(entry.size)}</span>
      </span>
    );
  }
  return (
    <button
      type="button"
      className={`tree-block has-changes${selected ? ' is-selected' : ''}`}
      data-path={entry.path}
      data-changed="true"
      aria-pressed={selected}
      onClick={() => onSelectPath(entry.path)}
      aria-label={`${entry.name}, ${statusLabels[changed.status].toLowerCase()} file`}
    >
      <span className="tree-name">{entry.name}</span>
      <span className="tree-meta">{formatBytes(entry.size)}</span>
      <span className={`status status-${changed.status}`}>{changed.status}</span>
    </button>
  );
}
