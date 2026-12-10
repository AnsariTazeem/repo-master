import { useEffect, useRef, useState } from 'react';
import {
  readFilePatch,
  type PatchLine,
  type MergeInventory,
  type MergeRecord,
  type RepositorySummary,
} from '../api.ts';
import { buildFileGraph, fileGraphLayout, fileGraphNodeX, fileGraphWidth, isSelectKey, scrollRowIntoView } from '../file-graph.ts';
import { useLoad, type Loadable } from '../hooks.ts';
import type { ChangedPath } from '../../server/git/landed-changes.ts';
import { Skeleton } from './states.tsx';
import { groupChangedFiles, hunkLabel, isBinaryPath, patchCounts, stepHunk } from '../dock-view.ts';
import type { MapFilters } from '../map-scene.ts';
import { plural, statusLabels } from '../format.ts';

const markers = { context: ' ', add: '+', remove: '-' } as const;
const kindLabels = { context: 'Unchanged', add: 'Added', remove: 'Removed' } as const;

const patchStatusLabels = {
  binary: 'is binary',
  missing: 'has missing file data',
  oversized: 'is too large to show',
  unavailable: 'is unavailable',
} as const;

/** Searchable changed-file tree on the left and the patch of the selected file on the right. */
export function DiffWorkspace({
  repository,
  merge,
  inventory,
  selectedPath,
  onSelectPath,
  filters,
}: {
  repository?: RepositorySummary;
  merge?: MergeRecord;
  inventory?: Loadable<MergeInventory>;
  selectedPath?: string;
  onSelectPath: (path: string) => void;
  filters: MapFilters;
}) {
  const [query, setQuery] = useState('');
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(new Set());
  const tree = useRef<HTMLDivElement>(null);
  useEffect(() => {
    scrollRowIntoView(tree.current?.querySelectorAll<HTMLElement>('[data-path]') ?? [], selectedPath);
  }, [selectedPath]);
  if (!merge || !repository) return <p>Select a merged PR to see its patch.</p>;
  if (!inventory || inventory.state === 'loading') return <Skeleton label="Reading the changed paths…" rows={5} />;
  if (inventory.state === 'error' || inventory.value.state === 'unavailable') {
    return (
      <div className="unavailable" role="status">
        <strong>Comparison unavailable</strong>
        <p>
          {inventory.state === 'ready' && inventory.value.state === 'unavailable' ? inventory.value.reason : 'The inventory service could not be reached.'} No file
          inventory is shown for this merge.
        </p>
      </div>
    );
  }
  const files = inventory.value.files;
  if (!files.length) return <p role="status">The pinned revisions have identical trees.</p>;
  const groups = groupChangedFiles(files, query, filters, expanded);
  const matching = groups.reduce((sum, group) => sum + group.count, 0);
  const selected = files.find((file) => file.path === selectedPath);
  return (
    <div className="diff-workspace">
      <div className="diff-tree" ref={tree}>
        <label className="sr-only" htmlFor="diff-search">
          Search changed files
        </label>
        <input id="diff-search" type="search" value={query} placeholder="Find changed files…" onChange={(event) => setQuery(event.target.value)} />
        <p className="diff-total" role="status">
          {matching === files.length ? `${plural(files.length, 'changed file')}` : `${matching} of ${plural(files.length, 'changed file')}`}
        </p>
        {!groups.length && <p role="status">No changed files match.</p>}
        {groups.map((group) => (
          <section key={group.folder} className="diff-folder" aria-label={group.folder}>
            <h3>
              <span className="diff-folder-name">{group.folder}</span>
              <span className="diff-folder-count">{group.count}</span>
            </h3>
            <ul>
              {group.shown.map((file) => (
                <li key={file.path} data-path={file.path} className={file.path === selectedPath ? 'is-selected' : undefined}>
                  <button type="button" className="path-button" aria-pressed={file.path === selectedPath} title={file.path} onClick={() => onSelectPath(file.path)}>
                    <span className={`status status-${file.status}`} title={statusLabels[file.status]}>
                      {file.status}
                    </span>
                    <code>{file.path.split('/').at(-1)}</code>
                  </button>
                  {isBinaryPath(file.path) && <span className="patch-note">Patch unavailable</span>}
                </li>
              ))}
            </ul>
            {group.hidden > 0 && (
              <button type="button" className="overview-expand" onClick={() => setExpanded(new Set([...expanded, group.folder]))}>
                Show {group.hidden} more
              </button>
            )}
          </section>
        ))}
      </div>
      <div className="diff-patch">
        {selectedPath ? (
          <FileHunks repository={repository} merge={merge} path={selectedPath} status={selected?.status} />
        ) : (
          <p role="status">Select a changed file to see its patch.</p>
        )}
      </div>
    </div>
  );
}

export function FileHunks({
  repository,
  merge,
  path,
  status,
}: {
  repository: RepositorySummary;
  merge: MergeRecord;
  path: string;
  status?: ChangedPath['status'];
}) {
  const patch = useLoad(
    (signal) => readFilePatch(repository, merge.number, path, signal),
    `patch:${repository.id}:${merge.number}:${path}`,
  );
  const [current, setCurrent] = useState(0);
  const hunkRefs = useRef<(HTMLTableElement | null)[]>([]);
  useEffect(() => setCurrent(0), [path]);
  const hunks = patch?.state === 'ready' && patch.value.state === 'available' ? patch.value.hunks : [];
  const go = (direction: 1 | -1) => {
    const next = stepHunk(current, hunks.length, direction);
    setCurrent(next);
    hunkRefs.current[next]?.scrollIntoView({ block: 'nearest' });
  };
  const counts = patchCounts(hunks);
  let body;
  if (!patch || patch.state === 'loading') body = <Skeleton label="Reading the patch…" rows={6} />;
  else if (patch.state === 'error') {
    body = (
      <div className="unavailable" role="status">
        <strong>Patch unavailable</strong>
        <p>The patch service could not be reached.</p>
      </div>
    );
  } else if (patch.value.state !== 'available') {
    body = (
      <div className="unavailable" role="status">
        <strong>Patch {patch.value.state === 'not-changed' ? 'unavailable' : patchStatusLabels[patch.value.state]}</strong>
        <p>{'reason' in patch.value ? patch.value.reason : 'This path is not part of the merge.'}</p>
      </div>
    );
  } else if (!patch.value.hunks.length) {
    body = <p role="status">No line changes are recorded for this file, for example a mode change.</p>;
  } else {
    body = patch.value.hunks.map((hunk, index) => (
      <table
        className={`hunk${index === current ? ' is-current' : ''}`}
        key={`${hunk.oldStart}:${hunk.newStart}`}
        ref={(element) => {
          hunkRefs.current[index] = element;
        }}
      >
        <caption>
          <code>
            @@ -{hunk.oldStart},{hunk.oldLines} +{hunk.newStart},{hunk.newLines} @@
          </code>{' '}
          {hunk.section}
        </caption>
        <tbody>
          {hunk.lines.map((line: PatchLine, lineIndex) => (
            <tr key={lineIndex} className={`line line-${line.kind}`}>
              <td className="line-number" aria-label="Old line">
                {line.oldLine}
              </td>
              <td className="line-number" aria-label="New line">
                {line.newLine}
              </td>
              <td className="line-text">
                <span className="visually-hidden">{kindLabels[line.kind]}: </span>
                <span aria-hidden="true">{markers[line.kind]}</span>
                <code>{line.text}</code>
                {line.noNewline && <em className="no-newline"> No newline at end of file</em>}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    ));
  }

  return (
    <section className="hunks" aria-labelledby="hunks-heading" tabIndex={-1}>
      <header className="hunks-header">
        <h2 id="hunks-heading">
          {status && <span className={`status status-${status}`}>{statusLabels[status]}</span>} <code>{path}</code>
        </h2>
        {hunks.length > 0 && (
          <span className="patch-counts">
            <span className="count-add">+{counts.added}</span> <span className="count-remove">−{counts.removed}</span>
          </span>
        )}
      </header>
      {hunks.length > 0 && (
        <div className="hunk-nav">
          <span role="status">{hunkLabel(current, hunks.length)}</span>
          <button type="button" disabled={current === 0} onClick={() => go(-1)}>
            Previous hunk
          </button>
          <button type="button" disabled={current >= hunks.length - 1} onClick={() => go(1)}>
            Next hunk
          </button>
        </div>
      )}
      <div className="hunk-scroll">{body}</div>
    </section>
  );
}

const formatCount = (count: number) => count.toLocaleString('en-US');

export function FileGraphView({
  repository,
  files,
  selectedPath,
  onSelectPath,
}: {
  repository: RepositorySummary;
  files: ChangedPath[];
  selectedPath?: string;
  onSelectPath: (path: string) => void;
}) {
  const graph = buildFileGraph(repository.name, files);
  const canvas = useRef<HTMLDivElement>(null);
  useEffect(() => {
    scrollRowIntoView(canvas.current?.querySelectorAll<SVGGElement>('.graph-file') ?? [], selectedPath);
  }, [selectedPath]);
  const { rowHeight, padding } = fileGraphLayout;
  const position = new Map(
    graph.nodes.map((node) => [node.id, { x: fileGraphNodeX(node.column), y: padding + (node.row + 0.5) * rowHeight }]),
  );
  const width = fileGraphWidth(graph.nodes);
  const height = graph.rows * rowHeight + 2 * padding;
  const directories = graph.nodes.filter((node) => node.kind === 'directory').length;
  const folders = `${formatCount(directories)} ${directories === 1 ? 'folder' : 'folders'}`;
  const preview = graph.shownFiles < graph.totalFiles;
  const summary = preview
    ? `Showing ${formatCount(graph.shownFiles)} of ${formatCount(graph.totalFiles)} landed files, grouped into ${folders}`
    : `${formatCount(graph.totalFiles)} landed ${graph.totalFiles === 1 ? 'file' : 'files'} grouped into ${folders}`;

  return (
    <figure className="file-graph">
      <ul className="graph-legend" aria-label="Highlighted statuses">
        {(Object.keys(statusLabels) as ChangedPath['status'][])
          .filter((status) => graph.counts[status])
          .map((status) => (
            <li key={status} className={`status-${status}`}>
              <span className="legend-mark" aria-hidden="true">
                {status}
              </span>
              {statusLabels[status]} {graph.counts[status]}
            </li>
          ))}
      </ul>
      <div className="graph-canvas" ref={canvas}>
        <svg viewBox={`0 0 ${width} ${height}`} width={width} height={height} role="img" aria-label={summary}>
          <g className="graph-edges">
            {graph.edges.map((edge) => {
              const from = position.get(edge.from)!;
              const to = position.get(edge.to)!;
              return <path key={edge.to} d={`M${from.x} ${from.y}V${to.y}H${to.x}`} />;
            })}
          </g>
          {graph.nodes.map((node) => {
            const { x, y } = position.get(node.id)!;
            const label = node.kind === 'root' ? repository.id : node.path;
            if (node.kind !== 'file' || !node.status) {
              return (
                <g key={node.id} className={`graph-node graph-${node.kind}`} data-path={node.path}>
                  <title>{node.kind === 'root' ? `Repository ${label}` : `Folder ${label}`}</title>
                  <rect x={x - 5} y={y - 5} width={10} height={10} rx={2} />
                  <text x={x + 12} y={y} dominantBaseline="central">
                    {node.label}
                  </text>
                </g>
              );
            }
            return (
              <g
                key={node.id}
                className={`graph-node graph-file status-${node.status}${node.path === selectedPath ? ' is-selected' : ''}`}
                data-path={node.path}
                data-status={node.status}
                role="button"
                tabIndex={0}
                aria-pressed={node.path === selectedPath}
                aria-label={`${statusLabels[node.status]}: ${label}`}
                onClick={() => onSelectPath(node.path)}
                onKeyDown={(event) => {
                  if (!isSelectKey(event.key)) return;
                  event.preventDefault();
                  onSelectPath(node.path);
                }}
              >
                <rect className="graph-focus" x={x - 13} y={y - 13} width={width - x + 5} height={26} rx={6} />
                <title>{`${statusLabels[node.status]}: ${label}`}</title>
                <circle cx={x} cy={y} r={9} />
                <text className="graph-badge" x={x} y={y} textAnchor="middle" dominantBaseline="central">
                  {node.status}
                </text>
                <text x={x + 15} y={y} dominantBaseline="central">
                  {node.label}
                </text>
              </g>
            );
          })}
        </svg>
      </div>
      <figcaption>
        {summary}. Lines show folder containment from the changed paths.
        {preview && ' The full inventory is listed in Diff.'}
      </figcaption>
    </figure>
  );
}
