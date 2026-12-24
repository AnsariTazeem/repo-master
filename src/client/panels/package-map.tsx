import { useEffect, useRef, useState } from 'react';
import { readPackageFiles, type RepositorySummary } from '../api.ts';
import { plural, statusLabels } from '../format.ts';
import { insidePackage, openedForMerge, packageLinks, type MapNode, type PackageMap } from '../package-map.ts';
import { blockWeight } from '../repository-tree.ts';
import type { ChangedPath } from '../../server/git/landed-changes.ts';

/**
 * A large repository at package level: one block per package sized by its file count, with the rest folded into one
 * block. Opening a package lists its files a page at a time. A selected merged PR marks its packages and the packages
 * that depend on them, and opens only the packages it changed.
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
          ? `. Among the individually shown packages, ${changed} changed in PR #${mergeNumber} and ${dependents} reference a changed package`
          : `. PR #${mergeNumber} changes ${plural(changed, 'package')}; ${plural(dependents, 'package')} depend on them`)}
        {map.aggregated && `. The ${plural(map.aggregated.packages, 'remaining package')} are grouped into one block`}
        {map.partial && `. ${map.partial}`}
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
            key={node.id}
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
  const role = node.role === 'changed' ? `, ${plural(node.changedFiles ?? 0, 'changed file')}` : node.role === 'dependent' ? ', depends on a changed package' : '';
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
      {node.role === 'dependent' && <span className="tree-meta">depends on a change</span>}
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
  const [paths, setPaths] = useState<string[]>([]);
  const [next, setNext] = useState<number | null | undefined>(0);
  const [failed, setFailed] = useState(false);
  const requests = useRef(new AbortController());
  useEffect(() => () => requests.current.abort(), []);
  const load = (offset: number) => {
    setNext(undefined);
    readPackageFiles(repository, revision, node.id, offset, requests.current.signal)
      .then((page) => {
        setPaths((current) => [...current, ...page.files]);
        setNext(page.nextOffset);
      })
      .catch(() => {
        if (!requests.current.signal.aborted) setFailed(true);
      });
  };
  useEffect(() => load(0), []);
  const { uses, usedBy } = packageLinks(map, node.id);
  const changed = files.filter((file) => file.path.startsWith(`${node.id}/`));
  // Changed files lead, so they are visible without scrolling.
  const ordered = [...changed.map((file) => file.path), ...paths.filter((path) => !changed.some((file) => file.path === path))];

  return (
    <section className="package-detail" aria-label={`Files of ${node.label}`} data-package-detail={node.id}>
      <h3>{node.label}</h3>
      <p>{node.id}</p>
      {uses.length > 0 && <p>Imports {uses.join(', ')}</p>}
      {usedBy.length > 0 && <p>Imported by {usedBy.join(', ')}</p>}
      {failed ? (
        <p role="status">The files of this package could not be read.</p>
      ) : (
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
      )}
      {next === undefined && !failed && <p role="status">Reading files…</p>}
      {typeof next === 'number' && next > 0 && (
        <button type="button" className="explorer-more" onClick={() => load(next)}>
          Show more files
        </button>
      )}
    </section>
  );
}
