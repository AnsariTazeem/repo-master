import { useState } from 'react';
import { ChevronDown, ChevronRight, File, Folder } from 'lucide-react';
import { readTree, type RepositorySummary } from '../api.ts';
import { useLoad } from '../hooks.ts';
import { plural, statusLabels } from '../format.ts';
import { changeDescription, changeMarker, countChanges } from '../repository-tree.ts';
import type { ChangedPath } from '../../server/git/landed-changes.ts';

/** Every folder of the landed revision; a folder's entries are read only when it is opened. */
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
  const [open, setOpen] = useState<ReadonlySet<string>>(new Set());
  const toggle = (path: string) =>
    setOpen((current) => {
      const next = new Set(current);
      if (!next.delete(path)) next.add(path);
      return next;
    });
  return (
    <ul className="explorer-tree" aria-label={label}>
      <Level
        repository={repository}
        revision={revision}
        files={files}
        directory=""
        depth={0}
        open={open}
        onToggle={toggle}
        selectedPath={selectedPath}
        onSelectPath={onSelectPath}
      />
    </ul>
  );
}

function Level({
  repository,
  revision,
  files,
  directory,
  depth,
  open,
  onToggle,
  selectedPath,
  onSelectPath,
}: {
  repository: RepositorySummary;
  revision: string;
  files: readonly ChangedPath[];
  directory: string;
  depth: number;
  open: ReadonlySet<string>;
  onToggle: (path: string) => void;
  selectedPath?: string;
  onSelectPath: (path: string) => void;
}) {
  const tree = useLoad(
    (signal) => readTree(repository, revision, directory, signal),
    `explorer-tree:${repository.id}:${revision}:${directory}`,
  );
  const indent = { paddingLeft: `${depth * 0.875}rem` };
  if (!tree || tree.state === 'loading') {
    return <li style={indent} role="status">Reading folder…</li>;
  }
  if (tree.state === 'error') return <li style={indent} role="status">This folder could not be read.</li>;

  return (
    <>
      {tree.value.entries.map((entry) => {
        if (entry.kind === 'directory') {
          const expanded = open.has(entry.path);
          const counts = countChanges(files, entry.path);
          const marker = changeMarker(counts);
          return (
            <li key={entry.path} style={indent}>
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
              {expanded && (
                <ul className="explorer-children">
                  <Level
                    repository={repository}
                    revision={revision}
                    files={files}
                    directory={entry.path}
                    depth={depth + 1}
                    open={open}
                    onToggle={onToggle}
                    selectedPath={selectedPath}
                    onSelectPath={onSelectPath}
                  />
                </ul>
              )}
            </li>
          );
        }
        const changed = files.find((file) => file.path === entry.path);
        return (
          <li key={entry.path} style={indent}>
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
              <span className="explorer-folder" data-path={entry.path}>
                <File size={14} aria-hidden="true" />
                {entry.name}
              </span>
            )}
          </li>
        );
      })}
      {tree.value.omitted > 0 && <li style={indent} role="status">{plural(tree.value.omitted, 'more entry')} not shown.</li>}
    </>
  );
}
