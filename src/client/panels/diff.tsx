import { useEffect, useRef, useState } from 'react';
import {
  readFilePatch,
  type PatchHunk,
  type PatchLine,
  type MergeInventory,
  type MergeRecord,
  type RepositorySummary,
} from '../api.ts';
import { buildFileGraph, fileGraphLayout, fileGraphNodeX, fileGraphWidth, isSelectKey, scrollRowIntoView } from '../file-graph.ts';
import { frameOffsets } from '../map-camera.ts';
import { stepHunk } from '../hunk-steps.ts';
import { useLoad, type Loadable } from '../hooks.ts';
import { statusLabels } from '../format.ts';
import { shortHead } from '../explorer-source.ts';
import type { ChangedPath } from '../../server/git/landed-changes.ts';
import { Skeleton } from './states.tsx';

export function Comparison({ merge }: { merge: MergeRecord }) {
  return (
    <dl className="comparison" aria-label="Pinned comparison">
      <dt>Before</dt>
      <dd>
        <code title="Revision before the merge">{shortHead(merge.before)}</code>
      </dd>
      <dt>Landed</dt>
      <dd>
        <code title="Revision after the merge">{shortHead(merge.landed)}</code>
      </dd>
    </dl>
  );
}

export function DiffInventory({
  merge,
  inventory,
  selectedPath,
  onSelectPath,
}: {
  merge: MergeRecord;
  inventory: Loadable<MergeInventory>;
  selectedPath?: string;
  onSelectPath: (path: string) => void;
}) {
  const rows = useRef<HTMLTableSectionElement>(null);
  useEffect(() => {
    scrollRowIntoView(rows.current?.rows ?? [], selectedPath);
  }, [selectedPath]);

  let body;
  if (inventory.state === 'loading') {
    body = <Skeleton label="Reading the changed paths…" rows={4} />;
  } else if (inventory.state === 'error' || inventory.value.state === 'unavailable') {
    body = (
      <div className="unavailable" role="status">
        <strong>Comparison unavailable</strong>
        <p>
          {inventory.state === 'ready' && inventory.value.state === 'unavailable'
            ? inventory.value.reason
            : 'The inventory service could not be reached.'}{' '}
          No file inventory is shown for this merge.
        </p>
      </div>
    );
  } else if (!inventory.value.files.length) {
    body = <p role="status">The pinned revisions have identical trees.</p>;
  } else {
    const counts = inventory.value.lineCounts;
    body = (
      <table className="inventory">
        <caption>{inventory.value.files.length} changed paths</caption>
        <thead>
          <tr>
            <th scope="col">Status</th>
            <th scope="col">Path</th>
            <th scope="col">Lines</th>
          </tr>
        </thead>
        <tbody ref={rows}>
          {inventory.value.files.map((file) => (
            <tr
              key={file.path}
              data-path={file.path}
              aria-current={file.path === selectedPath ? 'true' : undefined}
              className={file.path === selectedPath ? 'is-selected' : undefined}
            >
              <td>
                <span className={`status status-${file.status}`}>{statusLabels[file.status]}</span>
              </td>
              <td>
                <button
                  type="button"
                  className="path-button"
                  aria-pressed={file.path === selectedPath}
                  onClick={() => onSelectPath(file.path)}
                >
                  <code>{file.path}</code>
                </button>
              </td>
              <td className="line-counts">
                {counts?.[file.path] ? (
                  <>
                    <span className="count-add">+{counts[file.path].added}</span> <span className="count-remove">−{counts[file.path].removed}</span>
                  </>
                ) : null}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    );
  }

  return (
    <>
      {merge.label && <p className="merge-label">{merge.label}</p>}
      <p className="merge-title">
        <a href={merge.url} target="_blank" rel="noreferrer">
          PR #{merge.number}
        </a>
      </p>
      <Comparison merge={merge} />
      {body}
    </>
  );
}

const markers = { context: ' ', add: '+', remove: '-' } as const;
const kindLabels = { context: 'Unchanged', add: 'Added', remove: 'Removed' } as const;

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
    body = <HunkList key={`${repository.id}:${merge.number}:${path}`} hunks={patch.value.hunks} />;
  }

  return (
    <section className="hunks" aria-labelledby="hunks-heading" tabIndex={-1}>
      <h2 id="hunks-heading">
        Patch{status && <span className={`status status-${status}`}> {statusLabels[status]}</span>}{' '}
        <code>{path}</code>
      </h2>
      {body}
    </section>
  );
}

function HunkList({ hunks }: { hunks: readonly PatchHunk[] }) {
  const [active, setActive] = useState(0);
  const list = useRef<HTMLDivElement>(null);
  const step = (delta: -1 | 1) => {
    const next = stepHunk(active, delta, hunks.length);
    setActive(next);
    list.current?.querySelector(`[data-hunk="${next}"]`)?.scrollIntoView?.({ block: 'nearest' });
  };
  return (
    <>
      <div className="hunk-steps" role="group" aria-label="Step through hunks">
        <button type="button" onClick={() => step(-1)} disabled={active === 0}>
          Previous hunk
        </button>
        <span role="status">
          Hunk {active + 1} of {hunks.length}
        </span>
        <button type="button" onClick={() => step(1)} disabled={active >= hunks.length - 1}>
          Next hunk
        </button>
      </div>
      <div ref={list}>
        {hunks.map((hunk, index) => (
        <table
          className={`hunk${index === active ? ' is-active' : ''}`}
          key={`${hunk.oldStart}:${hunk.newStart}`}
          data-hunk={index}
          aria-current={index === active ? 'true' : undefined}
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
        ))}
      </div>
    </>
  );
}

const patchStatusLabels = {
  binary: 'is binary',
  missing: 'has missing file data',
  oversized: 'is too large to show',
  unavailable: 'is unavailable',
} as const;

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
  const [dimension, setDimension] = useState<'2d' | '3d'>('2d');
  const [hidden, setHidden] = useState<ReadonlySet<ChangedPath['status']>>(new Set());
  const [filtersOpen, setFiltersOpen] = useState(false);
  const [legendOpen, setLegendOpen] = useState(true);
  const [framed, setFramed] = useState(false);
  const allStatuses = buildFileGraph(repository.name, files).counts;
  const graph = buildFileGraph(repository.name, files.filter((file) => !hidden.has(file.status)));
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
  // Frame the highlighted files: centre them in the visible area whenever the set of files changes.
  const framing = graph.nodes
    .filter((node) => node.kind === 'file')
    .map((node) => `${node.path}`)
    .join('\n');
  useEffect(() => {
    const element = canvas.current;
    if (!element) return;
    const points = graph.nodes
      .filter((node) => node.kind === 'file')
      .map((node) => ({ x: fileGraphNodeX(node.column), y: padding + (node.row + 0.5) * rowHeight }));
    const offsets = frameOffsets(points, { width, height }, { width: element.clientWidth, height: element.clientHeight });
    element.scrollLeft = offsets.left;
    element.scrollTop = offsets.top;
    setFramed(points.length > 0);
  }, [framing, dimension]);
  const preview = graph.shownFiles < graph.totalFiles;
  const summary = preview
    ? `Showing ${formatCount(graph.shownFiles)} of ${formatCount(graph.totalFiles)} landed files, grouped into ${folders}`
    : `${formatCount(graph.totalFiles)} landed ${graph.totalFiles === 1 ? 'file' : 'files'} grouped into ${folders}`;

  return (
    <figure className="file-graph">
      <div className="graph-toolbar">
        <div role="group" aria-label="Map dimension">
          {(['2d', '3d'] as const).map((value) => (
            <button key={value} type="button" aria-pressed={dimension === value} onClick={() => setDimension(value)}>
              {value === '2d' ? '2D' : '3D'}
            </button>
          ))}
        </div>
        <button type="button" aria-expanded={filtersOpen} aria-controls="graph-filters" onClick={() => setFiltersOpen(!filtersOpen)}>
          Filters{hidden.size ? ` (${hidden.size} hidden)` : ''}
        </button>
        <button type="button" aria-expanded={legendOpen} aria-controls="graph-legend" onClick={() => setLegendOpen(!legendOpen)}>
          Legend
        </button>
      </div>
      {filtersOpen && (
        <fieldset className="graph-filters" id="graph-filters">
          <legend>Show statuses</legend>
          {(Object.keys(statusLabels) as ChangedPath['status'][])
            .filter((status) => allStatuses[status])
            .map((status) => (
              <label key={status}>
                <input
                  type="checkbox"
                  checked={!hidden.has(status)}
                  onChange={() => {
                    const next = new Set(hidden);
                    if (!next.delete(status)) next.add(status);
                    setHidden(next);
                  }}
                />
                {statusLabels[status]} {allStatuses[status]}
              </label>
            ))}
        </fieldset>
      )}
      {legendOpen && (
        <ul className="graph-legend" id="graph-legend" aria-label="Highlighted statuses">
          {(Object.keys(statusLabels) as ChangedPath['status'][])
            .filter((status) => allStatuses[status])
            .map((status) => (
              <li key={status} className={`status-${status}`}>
                <span className="legend-mark" aria-hidden="true">
                  {status}
                </span>
                {statusLabels[status]} {allStatuses[status]}
              </li>
            ))}
        </ul>
      )}
      <div className={`graph-canvas graph-${dimension}`} ref={canvas} data-camera={framed ? 'framed' : undefined}>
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
