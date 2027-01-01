import { readTree, type RepositorySummary, type TreeEntry } from '../api.ts';
import { useEffect, useRef, useState } from 'react';
import type { Loadable } from '../hooks.ts';
import { pinnedSourceUrl } from '../map-source.ts';
import { repositoryAccessCurrent } from '../repository-access.ts';
import { plural, statusLabels } from '../format.ts';
import {
  blockWeight,
  breadcrumbs,
  changeDescription,
  changeMarker,
  countChanges,
} from '../repository-tree.ts';
import type { ChangedPath } from '../../server/git/landed-changes.ts';
import { Skeleton } from './states.tsx';

/** A directory of the displayed pinned revision, with changed areas marked. */
type RepositoryMapProps = {
  repository: RepositorySummary;
  revision: string;
  files: readonly ChangedPath[];
  directory: string;
  onOpenDirectory: (path: string) => void;
  selectedPath?: string;
  onSelectPath: (path: string) => void;
};

export function RepositoryMap(props: RepositoryMapProps) {
  const { repository, revision, directory, onOpenDirectory } = props;
  const crumbs = breadcrumbs(repository.name, directory);
  const scope = JSON.stringify([repository.id, repository.accessScope ?? null, revision, directory]);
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
      <DirectoryContents key={scope} {...props} />
    </div>
  );
}

function DirectoryContents({ repository, revision, files, directory, onOpenDirectory, selectedPath, onSelectPath }: RepositoryMapProps) {
  const [tree, setTree] = useState<Loadable<Awaited<ReturnType<typeof readTree>>>>({ state: 'loading' });
  const [retrying, setRetrying] = useState(false);
  const request = useRef<AbortController | undefined>(undefined);
  const content = useRef<HTMLDivElement>(null);
  const returnFocus = useRef<HTMLButtonElement | undefined>(undefined);

  const load = (from?: HTMLButtonElement) => {
    if (request.current) return;
    const controller = new AbortController();
    request.current = controller;
    if (from) setRetrying(true);
    const active = () => request.current === controller && !controller.signal.aborted;
    readTree(repository, revision, directory, controller.signal)
      .then((value) => {
        if (!active()) return;
        if (from && document.activeElement === from) returnFocus.current = from;
        setTree({ state: 'ready', value });
      })
      .catch(() => { if (active()) setTree({ state: 'error' }); })
      .finally(() => {
        if (!active()) return;
        request.current = undefined;
        setRetrying(false);
      });
  };
  useEffect(() => {
    load();
    return () => { request.current?.abort(); request.current = undefined; };
  }, []);
  useEffect(() => {
    const from = returnFocus.current;
    returnFocus.current = undefined;
    if (!from || (document.activeElement !== from && document.activeElement !== document.body)) return;
    (content.current?.querySelector<HTMLButtonElement>('button[data-path]') ?? content.current)?.focus();
  }, [tree]);

  let body;
  if (tree.state === 'loading') body = <Skeleton label="Reading the repository tree…" rows={5} />;
  else if (tree.state === 'error') {
    body = (
      <div className="unavailable">
        <strong>Repository tree unavailable</strong>
        <p role="status">{retrying ? 'Reading folder…' : 'The tree of the selected revision could not be read from the local Git data.'}</p>
        <button type="button" aria-label={'Retry reading ' + (directory || repository.name)} aria-disabled={retrying}
          onClick={(event) => { if (!retrying) load(event.currentTarget); }}>Retry</button>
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
                sourceUrl={entry.kind === 'file' ? pinnedSourceUrl(repository, revision, entry.path) : undefined}
                onOpenSource={(url) => { if (repositoryAccessCurrent(repository)) window.open(url, '_blank', 'noopener,noreferrer'); }}
                files={files}
                selected={entry.path === selectedPath}
                onOpenDirectory={onOpenDirectory}
                onSelectPath={onSelectPath}
              />
            </li>
          ))}
        </ul>
        {omitted > 0 && <p className="tree-omitted" role="status">{omitted} more {omitted === 1 ? 'entry' : 'entries'} not shown in this folder.</p>}
      </>
    );
  }

  return <div ref={content} tabIndex={-1}>{body}</div>;
}

function TreeBlock({
  entry,
  sourceUrl,
  onOpenSource,
  files,
  selected,
  onOpenDirectory,
  onSelectPath,
}: {
  entry: TreeEntry;
  sourceUrl?: string;
  onOpenSource: (url: string) => void;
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
          {plural(entry.fileCount, 'file')}
        </span>
        {marker && <span className="tree-marker">{marker}</span>}
      </button>
    );
  }

  const changed = files.find((file) => file.path === entry.path);
  if (!changed) {
    if (sourceUrl) return (
      <button type="button" className="tree-block" data-path={entry.path}
        aria-label={'Open source for ' + entry.path + ' on GitHub (new tab)'} onClick={() => onOpenSource(sourceUrl)}>
        <span className="tree-name">{entry.name}</span>
        <span className="tree-meta">Open source ↗</span>
      </button>
    );
    return (
      <span className="tree-block tree-static" data-path={entry.path}>
        <span className="tree-name">{entry.name}</span>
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
      <span className={`status status-${changed.status}`}>{changed.status}</span>
    </button>
  );
}
