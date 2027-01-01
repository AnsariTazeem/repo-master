import { useEffect, useRef, useState } from 'react';
import { readPackageFiles, type RepositorySummary } from '../api.ts';
import { plural, statusLabels } from '../format.ts';
import { insidePackage, openedForMerge, packageLinks, type MapNode, type PackageMap } from '../package-map.ts';
import { blockWeight } from '../repository-tree.ts';
import type { ChangedPath } from '../../server/git/landed-changes.ts';

/**
 * A large repository at package level: one block per package sized by its file count, with the rest folded into one
 * block. Opening a package lists its files a page at a time. A selected merged PR marks its packages and the packages
 * with detected reference paths to them, and opens only the packages it changed.
 */
export function PackageMapView({
  repository,
  revision,
  map,
  mergeNumber,
  files,
  selectedPath,
  onSelectPath,
}: {
  repository: RepositorySummary;
  revision: string;
  map: PackageMap;
  mergeNumber?: number;
  files: readonly ChangedPath[];
  selectedPath?: string;
  onSelectPath: (path: string) => void;
}) {
  const [opened, setOpened] = useState<readonly string[]>(() => openedForMerge(map.nodes));
  useEffect(() => setOpened(openedForMerge(map.nodes)), [revision, mergeNumber, map]);
  const toggle = (id: string) => setOpened((current) => (current.includes(id) ? current.filter((item) => item !== id) : [...current, id]));
  const largest = Math.max(1, ...map.nodes.map((node) => node.fileCount));
  const changed = map.nodes.filter((node) => node.role === 'changed').length;
  const dependents = map.nodes.filter((node) => node.role === 'dependent').length;

  return (
    <div className="repository-map package-map">
      <p className="package-map-summary" role="status">
        {plural(map.totalPackages, 'package')}, {plural(map.totalFiles, 'file')}
        {mergeNumber !== undefined && (map.aggregated
          ? `. Among the individually shown packages, ${changed} changed in PR #${mergeNumber}; ${plural(dependents, 'possible dependent')} identified through detected links`
          : `. PR #${mergeNumber} changes ${plural(changed, 'package')}; ${plural(dependents, 'possible dependent')} identified through detected links`)}
        {map.aggregated && `. The ${plural(map.aggregated.packages, 'remaining package')} are grouped into one block`}
        {map.partial && `. ${map.partial}`}
      </p>
      <p className="package-map-summary">Package links are inferred from available manifests, project references and sampled source files; this is not a complete dependency analysis.
        {mergeNumber !== undefined && ' PR highlighting identifies possible dependents within two detected links.'}
      </p>
      <ul className="tree-blocks" aria-label={`Packages of ${repository.name}`}>
        {map.nodes.map((node) => (
          <li key={node.id} className="tree-block-item" style={{ flexGrow: blockWeight(node.fileCount, largest) }}>
            <PackageBlock node={node} open={opened.includes(node.id)} onToggle={toggle} />
          </li>
        ))}
      </ul>
      {opened
        .map((id) => map.nodes.find((node) => node.id === id && node.kind === 'package'))
        .filter((node): node is MapNode => node !== undefined)
        .map((node) => (
          <PackageDetail
            key={JSON.stringify([repository.id, repository.accessScope, revision, node.id])}
            repository={repository}
            revision={revision}
            map={map}
            node={node}
            files={files}
            selectedPath={selectedPath}
            onSelectPath={onSelectPath}
          />
        ))}
    </div>
  );
}

function PackageBlock({ node, open, onToggle }: { node: MapNode; open: boolean; onToggle: (id: string) => void }) {
  const tone = node.kind === 'aggregate' ? ' is-aggregate' : node.role === 'changed' ? ' is-changed has-changes' : node.role === 'dependent' ? ' is-dependent' : '';
  const role = node.role === 'changed' ? `, ${plural(node.changedFiles ?? 0, 'changed file')}` : node.role === 'dependent' ? ', possible dependent through detected package links' : '';
  if (node.kind === 'aggregate') {
    return (
      <span className={`tree-block package-block${tone}`} data-package="others">
        <span className="tree-name">{node.label}</span>
        <span className="tree-meta">{plural(node.fileCount, 'file')}</span>
      </span>
    );
  }
  return (
    <button
      type="button"
      className={`tree-block package-block${tone}${open ? ' is-selected' : ''}`}
      data-package={node.id}
      data-role={node.role}
      aria-expanded={open}
      aria-label={`${node.label}, package in ${node.id}, ${plural(node.fileCount, 'file')}${role}`}
      onClick={() => onToggle(node.id)}
    >
      <span className="tree-name">{node.label}</span>
      <span className="tree-meta">{plural(node.fileCount, 'file')}</span>
      {node.role === 'changed' && <span className="tree-marker">{plural(node.changedFiles ?? 0, 'changed file')}</span>}
      {node.role === 'dependent' && <span className="tree-meta">Possible dependent</span>}
    </button>
  );
}

function PackageDetail({
  repository,
  revision,
  map,
  node,
  files,
  selectedPath,
  onSelectPath,
}: {
  repository: RepositorySummary;
  revision: string;
  map: PackageMap;
  node: MapNode;
  files: readonly ChangedPath[];
  selectedPath?: string;
  onSelectPath: (path: string) => void;
}) {
  type PageState = { paths: string[]; next: number | null; status: 'reading' | 'ready' | 'failed'; retrying?: boolean };
  const [page, setPage] = useState<PageState>({ paths: [], next: 0, status: 'reading' });
  const latest = useRef(page);
  const requests = useRef<AbortController | undefined>(undefined);
  const pending = useRef(false);
  const heading = useRef<HTMLHeadingElement>(null);
  const commit = (state: PageState) => {
    latest.current = state;
    setPage(state);
  };
  const load = (offset: number, from?: HTMLButtonElement) => {
    const controller = requests.current;
    const previous = latest.current;
    if (!controller || controller.signal.aborted || pending.current || previous.next !== offset) return;
    pending.current = true;
    commit({ ...previous, status: 'reading', retrying: previous.status === 'failed' });
    const active = () => requests.current === controller && !controller.signal.aborted;
    readPackageFiles(repository, revision, node.id, offset, controller.signal)
      .then((result) => {
        if (!active()) return;
        const returnFocus = from && document.activeElement === from && result.nextOffset === null;
        commit({ paths: offset === 0 ? result.files : [...previous.paths, ...result.files], next: result.nextOffset, status: 'ready' });
        if (returnFocus) requestAnimationFrame(() => {
          if (active() && (document.activeElement === from || document.activeElement === document.body)) heading.current?.focus();
        });
      })
      .catch(() => {
        if (active()) commit({ ...previous, status: 'failed' });
      })
      .finally(() => { if (active()) pending.current = false; });
  };
  useEffect(() => {
    const controller = new AbortController();
    requests.current = controller;
    pending.current = false;
    load(0);
    return () => controller.abort();
  }, []);
  const { paths, next, status, retrying } = page;
  const failed = status === 'failed';
  const reading = status === 'reading';
  const retry = failed || retrying;
  const { uses, usedBy } = packageLinks(map, node.id);
  const changed = files.filter((file) => file.path.startsWith(`${node.id}/`));
  // Changed files lead, so they are visible without scrolling.
  const ordered = [...changed.map((file) => file.path), ...paths.filter((path) => !changed.some((file) => file.path === path))];

  return (
    <section className="package-detail" aria-label={`Files of ${node.label}`} data-package-detail={node.id}>
      <h3 tabIndex={-1} ref={heading}>{node.label}</h3>
      <p>{node.id}</p>
      {uses.length > 0 && <p>Detected references to: {uses.join(', ')}</p>}
      {usedBy.length > 0 && <p>Detected references from: {usedBy.join(', ')}</p>}
      {uses.length === 0 && usedBy.length === 0 && <p>No package links detected for this package in this map.</p>}
      {failed && <p role="status">{paths.length ? 'The next files could not be read.' : 'The files of this package could not be read.'} Retry to continue.</p>}
      <ul className="package-files">
        {ordered.map((path) => {
          const change = changed.find((file) => file.path === path);
          return (
            <li key={path}>
              {change ? (
                <button
                  type="button"
                  data-path={path}
                  aria-pressed={path === selectedPath}
                  aria-label={`${insidePackage(node.id, path)}, ${statusLabels[change.status].toLowerCase()} file`}
                  title={path}
                  onClick={() => onSelectPath(path)}
                >
                  {insidePackage(node.id, path)}
                </button>
              ) : (
                <span title={path}>{insidePackage(node.id, path)}</span>
              )}
            </li>
          );
        })}
      </ul>
      {reading && <p role="status">Reading files…</p>}
      {next !== null && (next > 0 || retry) && (
        <button type="button" className="explorer-more" aria-disabled={reading} onClick={(event) => {
          if (!reading) load(next, event.currentTarget);
        }}>
          {retry ? 'Retry files' : 'Show more files'}
        </button>
      )}
    </section>
  );
}
