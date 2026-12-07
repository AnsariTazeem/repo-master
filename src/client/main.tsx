import { useEffect, useId, useRef, useState, type FormEvent, type KeyboardEvent, type ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import {
  addRepository,
  askQuestion,
  listMerges,
  listRepositories,
  readFilePatch,
  readImpact,
  readInventory,
  readOverview,
  readSource,
  type ChatReply,
  type Citation,
  type FilePatchResponse,
  type ImpactDependent,
  type ImpactFinding,
  type ImpactResult,
  type ImpactStep,
  type PatchLine,
  type MergeInventory,
  type MergeRecord,
  type OverviewReport,
  type OverviewResult,
  type RepositorySummary,
} from './api.ts';
import { initiallyOpenGroups, overviewBudget, visibleItems } from './overview-view.ts';
import {
  buildFileGraph,
  fileGraphLayout,
  fileGraphNodeX,
  fileGraphWidth,
  fileSelectionScope,
  isSelectKey,
  scrollRowIntoView,
  resolveSelectedPath,
} from './file-graph.ts';
import {
  impactGraphLayout,
  impactRowY,
  layoutImpactPath,
  resolveImpactSelection,
  roleLabels,
  sourceWindow,
  spanLabel,
  type ImpactSelection,
} from './impact-graph.ts';
import { citationImpact, citationLabel, stripCitationMarkers, submitsOnKey } from './chat-view.ts';
import { buildExplorerRows, filterExplorerRows, filterMerges, nextTabIndex } from './workspace-panels.ts';
import type { ChangedPath } from '../server/git/landed-changes.ts';
import './style.css';

interface Selection {
  repository?: string;
  merge?: number;
  /** Selected landed file, kept in the address so a reload or shared link reopens it. */
  path?: string;
}

type Loadable<T> = { state: 'loading' } | { state: 'error' } | { state: 'ready'; value: T };

const statusLabels = { A: 'Added', D: 'Deleted', M: 'Modified', T: 'Type changed' } as const;

function readSelection(): Selection {
  const params = new URLSearchParams(window.location.search);
  const merge = params.get('merge');
  return {
    repository: params.get('repository') ?? undefined,
    merge: merge && /^[1-9]\d*$/.test(merge) ? Number(merge) : undefined,
    path: params.get('path') || undefined,
  };
}

function writeSelection(selection: Selection) {
  const params = new URLSearchParams();
  if (selection.repository) params.set('repository', selection.repository);
  if (selection.merge) params.set('merge', String(selection.merge));
  if (selection.merge && selection.path) params.set('path', selection.path);
  const query = params.toString();
  window.history.pushState(null, '', query ? `?${query}` : window.location.pathname);
}

function useSelection() {
  const [selection, setSelection] = useState(readSelection);

  useEffect(() => {
    const onPopState = () => setSelection(readSelection());
    window.addEventListener('popstate', onPopState);
    return () => window.removeEventListener('popstate', onPopState);
  }, []);

  const select = (next: Selection) => {
    writeSelection(next);
    setSelection(next);
  };
  return [selection, select] as const;
}

function useLoad<T>(load: ((signal: AbortSignal) => Promise<T>) | undefined, key: string): Loadable<T> | undefined {
  const [result, setResult] = useState<{ key: string; value: Loadable<T> }>();

  useEffect(() => {
    if (!load) return;
    const request = new AbortController();
    setResult({ key, value: { state: 'loading' } });
    load(request.signal)
      .then((value) => setResult({ key, value: { state: 'ready', value } }))
      .catch(() => {
        if (!request.signal.aborted) setResult({ key, value: { state: 'error' } });
      });
    return () => request.abort();
    // `key` identifies the request; `load` is recreated on every render.
  }, [key]);

  if (!load) return undefined;
  return result?.key === key ? result.value : { state: 'loading' };
}

/** Like `useLoad`, but reloads every second while `poll` is set and keeps showing the last result meanwhile. */
function usePolled<T>(
  load: ((signal: AbortSignal) => Promise<T>) | undefined,
  key: string,
  poll: boolean,
  version = '',
): [Loadable<T> | undefined, () => void] {
  const [result, setResult] = useState<{ key: string; value: Loadable<T> }>();
  const [tick, setTick] = useState(0);

  useEffect(() => {
    if (!load) return;
    const request = new AbortController();
    load(request.signal)
      .then((value) => setResult({ key, value: { state: 'ready', value } }))
      .catch(() => {
        if (request.signal.aborted) return;
        setResult((previous) => (previous?.key === key && previous.value.state === 'ready' ? previous : { key, value: { state: 'error' } }));
      });
    return () => request.abort();
    // `key` identifies the request; `load` is recreated on every render.
  }, [key, tick, version]);

  useEffect(() => {
    if (!poll) return;
    const timer = setTimeout(() => setTick((value) => value + 1), 1000);
    return () => clearTimeout(timer);
  }, [poll, tick, result]);

  const reload = () => setTick((value) => value + 1);
  if (!load) return [undefined, reload];
  return [result?.key === key ? result.value : { state: 'loading' }, reload];
}

const isPending = (status?: string) => status === 'queued' || status === 'importing';

const unready = (merge: MergeRecord) =>
  merge.status === 'queued' || merge.status === 'importing' || merge.status === 'failed';

const shortRevision = (revision: string) => revision.slice(0, 12);

const mergeNotes: Partial<Record<NonNullable<MergeRecord['status']>, string>> = {
  queued: 'Queued',
  importing: 'Importing…',
  failed: 'Import failed',
  partial: 'Submitted patch',
};

function MergedPrs({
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

function Explorer({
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

interface TabDefinition {
  id: string;
  label: string;
  content: ReactNode;
}

/** Tablist with roving focus: arrow keys, Home and End move between tabs and select them. */
function Tabs({
  label,
  tabs,
  active,
  onChange,
  idPrefix,
}: {
  label: string;
  tabs: TabDefinition[];
  active: string;
  onChange: (id: string) => void;
  idPrefix: string;
}) {
  const buttons = useRef<(HTMLButtonElement | null)[]>([]);
  const current = Math.max(0, tabs.findIndex((tab) => tab.id === active));
  const onKeyDown = (event: KeyboardEvent) => {
    const next = nextTabIndex(event.key, current, tabs.length);
    if (next === undefined) return;
    event.preventDefault();
    onChange(tabs[next].id);
    buttons.current[next]?.focus();
  };

  return (
    <>
      <div role="tablist" aria-label={label} onKeyDown={onKeyDown}>
        {tabs.map((tab, index) => (
          <button
            key={tab.id}
            ref={(element) => {
              buttons.current[index] = element;
            }}
            type="button"
            role="tab"
            id={`${idPrefix}-${tab.id}-tab`}
            aria-selected={index === current}
            aria-controls={`${idPrefix}-${tab.id}-panel`}
            tabIndex={index === current ? 0 : -1}
            onClick={() => onChange(tab.id)}
          >
            {tab.label}
          </button>
        ))}
      </div>
      <div
        role="tabpanel"
        id={`${idPrefix}-${tabs[current].id}-panel`}
        aria-labelledby={`${idPrefix}-${tabs[current].id}-tab`}
        className="tab-panel"
      >
        {tabs[current].content}
      </div>
    </>
  );
}

function Comparison({ merge }: { merge: MergeRecord }) {
  return (
    <dl className="comparison" aria-label="Pinned comparison">
      <dt>Before</dt>
      <dd>
        <code>{merge.before}</code>
      </dd>
      <dt>Landed</dt>
      <dd>
        <code>{merge.landed}</code>
      </dd>
    </dl>
  );
}

function DiffInventory({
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
    body = <p role="status">Reading the changed paths…</p>;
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
    body = (
      <table className="inventory">
        <caption>{inventory.value.files.length} changed paths</caption>
        <thead>
          <tr>
            <th scope="col">Status</th>
            <th scope="col">Path</th>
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

function FileHunks({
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
  if (!patch || patch.state === 'loading') body = <p role="status">Reading the patch…</p>;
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
    body = patch.value.hunks.map((hunk) => (
      <table className="hunk" key={`${hunk.oldStart}:${hunk.newStart}`}>
        <caption>
          <code>
            @@ -{hunk.oldStart},{hunk.oldLines} +{hunk.newStart},{hunk.newLines} @@
          </code>{' '}
          {hunk.section}
        </caption>
        <tbody>
          {hunk.lines.map((line: PatchLine, index) => (
            <tr key={index} className={`line line-${line.kind}`}>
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
      <h2 id="hunks-heading">
        Patch{status && <span className={`status status-${status}`}> {statusLabels[status]}</span>}{' '}
        <code>{path}</code>
      </h2>
      {body}
    </section>
  );
}

const patchStatusLabels = {
  binary: 'is binary',
  missing: 'has missing file data',
  oversized: 'is too large to show',
  unavailable: 'is unavailable',
} as const;

const formatCount = (count: number) => count.toLocaleString('en-US');

function FileGraphView({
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

const plural = (count: number, word: string) => `${count} ${word}${count === 1 ? '' : 's'}`;

interface ImpactPathSelection {
  finding: ImpactFinding;
  dependent?: ImpactDependent;
  step?: ImpactStep;
}

function ImpactPathMap({
  selection,
  onSelectEdge,
}: {
  selection: ImpactPathSelection;
  onSelectEdge: (index: number) => void;
}) {
  const { finding, dependent, step } = selection;
  const graph = layoutImpactPath(finding.changed, dependent);
  const { padding, labelX } = impactGraphLayout;
  const x = padding + 9;
  const summary = dependent
    ? `${dependent.node.name} depends on ${finding.changed.name} through ${plural(dependent.hops, 'hop')}`
    : `${finding.changed.name} changed in this merge`;
  return (
    <figure className="file-graph impact-graph">
      <ul className="graph-legend" aria-label="Impact legend">
        <li className="impact-changed">
          <span className="legend-mark" aria-hidden="true" />
          {roleLabels.changed}
        </li>
        {dependent && (
          <li className="impact-dependent">
            <span className="legend-mark" aria-hidden="true" />
            {roleLabels.dependent}
          </li>
        )}
      </ul>
      <div className="graph-canvas">
        <svg viewBox={`0 0 ${graph.width} ${graph.height}`} width={graph.width} height={graph.height} role="img" aria-label={summary}>
          <g className="graph-edges">
            {graph.edges.map((edge) => {
              const evidence = dependent!.path[edge.index];
              const top = impactRowY(edge.fromRow);
              const bottom = impactRowY(edge.toRow);
              const middle = (top + bottom) / 2;
              const selected = step === evidence;
              const label = `${evidence.kind} at ${spanLabel(evidence)}`;
              return (
                <g
                  key={edge.index}
                  className={`impact-edge${selected ? ' is-selected' : ''}`}
                  data-edge={edge.index}
                  role="button"
                  tabIndex={0}
                  aria-pressed={selected}
                  aria-label={`Show source for ${evidence.from.name} ${label}`}
                  onClick={() => onSelectEdge(edge.index)}
                  onKeyDown={(event) => {
                    if (!isSelectKey(event.key)) return;
                    event.preventDefault();
                    onSelectEdge(edge.index);
                  }}
                >
                  <title>{label}</title>
                  <path d={`M${x} ${top + 10}V${bottom - 10}`} />
                  <text x={x + 14} y={middle} dominantBaseline="central">
                    {evidence.kind} · line {evidence.span.startLine}
                  </text>
                </g>
              );
            })}
          </g>
          {graph.nodes.map((node) => {
            const y = impactRowY(node.row);
            return (
              <g key={node.id} className={`graph-node impact-node impact-${node.role}`} data-role={node.role} data-id={node.id}>
                <title>{`${roleLabels[node.role]}: ${node.path}`}</title>
                <circle cx={x} cy={y} r={9} />
                <text x={x + labelX - 9} y={y} dominantBaseline="central">
                  {node.label}
                </text>
              </g>
            );
          })}
        </svg>
      </div>
      <figcaption>
        {summary}. {dependent ? 'Select a line on the path to see its source span.' : 'Select a possible effect to see its path.'}
      </figcaption>
    </figure>
  );
}

function EdgeSource({ repository, step }: { repository: RepositorySummary; step: ImpactStep }) {
  const range = sourceWindow(step.span);
  const source = useLoad(
    (signal) => readSource(repository, step.revision, step.path, range, signal),
    `source:${repository.id}:${step.revision}:${step.path}:${range.start}:${range.end}`,
  );
  return (
    <section className="edge-source" aria-label="Source span">
      <h3>
        <code>{spanLabel(step)}</code>
      </h3>
      <p>
        {step.from.name} {step.kind} {step.to.name}
      </p>
      {!source || source.state === 'loading' ? (
        <p role="status">Reading the source…</p>
      ) : source.state === 'error' ? (
        <p role="status">The source for this span is unavailable.</p>
      ) : (
        <table className="hunk">
          <tbody>
            {source.value.lines.map((line) => {
              const inside = line.number >= step.span.startLine && line.number <= step.span.endLine;
              return (
                <tr key={line.number} className={inside ? 'line line-span' : 'line'}>
                  <td className="line-number">{line.number}</td>
                  <td className="line-text">
                    <code>{line.text}</code>
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      )}
    </section>
  );
}

const effectNote = (hops: number) => `Possible effect · ${plural(hops, 'hop')}`;

function ImpactPanel({
  repository,
  impact,
  selection,
  resolved,
  onSelect,
  onExpand,
}: {
  repository: RepositorySummary;
  impact?: Loadable<ImpactResult>;
  selection?: ImpactSelection;
  resolved?: ImpactPathSelection;
  onSelect: (selection: ImpactSelection) => void;
  onExpand: (endpoint: string) => void;
}) {
  if (!impact) return <p>Select a merged PR to see what depends on its changes.</p>;
  if (impact.state === 'loading') return <p role="status">Reading the impact…</p>;
  if (impact.state === 'error') {
    return (
      <div className="unavailable" role="status">
        <strong>Impact unavailable</strong>
        <p>The impact service could not be reached.</p>
      </div>
    );
  }
  const report = impact.value;
  if (report.state === 'unavailable') {
    return (
      <div className="unavailable" role="status">
        <strong>Impact unavailable</strong>
        <p>{report.reason}</p>
      </div>
    );
  }

  const selectedFinding = resolved?.finding;
  return (
    <div className="impact">
      <p className="impact-summary">
        {plural(report.summary.endpoints, 'direct change')}, {plural(report.summary.dependents, 'possible effect')}. A source relationship
        shows what depends on a change. It does not show a runtime result.
      </p>
      <div className="impact-layout">
        <ul className="impact-findings" aria-label="Impact findings">
          {report.findings.map((finding) => {
            const endpointSelected = selection?.endpoint === finding.changed.id;
            return (
              <li key={finding.id} className="impact-finding">
                <button
                  type="button"
                  className="impact-endpoint"
                  aria-pressed={endpointSelected && !selection?.dependent}
                  onClick={() => onSelect({ endpoint: finding.changed.id })}
                >
                  <span className="impact-tag impact-tag-direct">Direct change</span>{' '}
                  <span className="finding-name">{finding.changed.name}</span>{' '}
                  <span className="finding-scope">{finding.changed.scope === 'symbol' ? 'symbol' : 'file-level'}</span>
                </button>
                {finding.traversal === 'unavailable' && <p className="impact-note">{finding.reason}</p>}
                {finding.dependents.length > 0 && (
                  <ul aria-label={`Dependents of ${finding.changed.name}`}>
                    {finding.dependents.map((dependent) => (
                      <li key={dependent.node.id}>
                        <button
                          type="button"
                          className="impact-dependent-button"
                          data-finding={dependent.node.name}
                          aria-pressed={endpointSelected && selection?.dependent === dependent.node.id}
                          title={dependent.node.path}
                          onClick={() => onSelect({ endpoint: finding.changed.id, dependent: dependent.node.id })}
                        >
                          <span className="finding-name">{dependent.node.name}</span>{' '}
                          <span className="impact-tag">{effectNote(dependent.hops)}</span>
                        </button>
                      </li>
                    ))}
                  </ul>
                )}
                {finding.traversal === 'indexed' && finding.dependents.length === 0 && (
                  <p className="impact-note">No dependents found within {plural(finding.depth, 'hop')} of the indexed files.</p>
                )}
                {finding.hidden.reason.map((reason) => (
                  <p key={reason} className="impact-note">
                    Not shown: {reason}.
                  </p>
                ))}
                {endpointSelected && finding.traversal === 'indexed' && finding.depth < report.depth.max && finding.hidden.depth > 0 && (
                  <button type="button" className="impact-expand" onClick={() => onExpand(finding.changed.id)}>
                    Expand to {report.depth.max} hops
                  </button>
                )}
              </li>
            );
          })}
        </ul>
        <div className="impact-detail">
          {resolved?.dependent ? (
            <>
              <h3>
                {resolved.dependent.node.name} → {selectedFinding!.changed.name}
              </h3>
              <p>
                {effectNote(resolved.dependent.hops)}. Each line is one source relationship, from the depending code down to the changed code.
              </p>
              <ol className="impact-path" aria-label="Evidenced path">
                {resolved.dependent.path.map((step, index) => (
                  <li key={index}>
                    <button
                      type="button"
                      aria-pressed={resolved.step === step}
                      onClick={() => onSelect({ ...selection!, edge: index })}
                    >
                      {step.from.name} {step.kind} {step.to.name} <code>{spanLabel(step)}</code>
                    </button>
                  </li>
                ))}
              </ol>
              {resolved.step && <EdgeSource repository={repository} step={resolved.step} />}
            </>
          ) : selectedFinding ? (
            <p>
              <strong>Direct change:</strong> {selectedFinding.changed.name} was edited in {plural(selectedFinding.changed.hunks.length, 'hunk')} of{' '}
              <code>{selectedFinding.changed.path}</code>. Select a possible effect to see how it depends on this change.
            </p>
          ) : (
            <p>Select a direct change or a possible effect.</p>
          )}
        </div>
      </div>
      {report.coverage.limits.length > 0 && (
        <section className="impact-limits" aria-label="Coverage limits">
          <h3>Coverage limits</h3>
          <ul>
            {report.coverage.limits.map((limit) => (
              <li key={`${limit.kind}:${limit.language ?? limit.detail}`}>
                {limit.detail} <span className="impact-note">({plural(limit.count, 'item')})</span>
              </li>
            ))}
          </ul>
        </section>
      )}
    </div>
  );
}

function OverviewGroups({
  report,
  onOpenDiff,
  onSelectPath,
}: {
  report: OverviewReport;
  onOpenDiff: () => void;
  onSelectPath: (path: string) => void;
}) {
  const [toggled, setToggled] = useState<Record<string, boolean>>({});
  const [expanded, setExpanded] = useState<Record<string, boolean>>({});
  const initiallyOpen = initiallyOpenGroups(report.groups);
  const symbolsByPath = new Map(report.symbols.map((entry) => [entry.path, entry.symbols]));

  return (
    <div className="overview">
      <p className="overview-scope">
        <code>{report.scope}</code> ·{' '}
        <button type="button" className="count-link" onClick={onOpenDiff}>
          {plural(report.changedFiles, 'changed file')}
        </button>
      </p>
      {report.groups.length === 0 && <p>The pinned revisions have identical trees.</p>}
      {report.groups.map((group) => {
        const open = toggled[group.id] ?? initiallyOpen.has(group.id);
        const files = visibleItems(group.files, overviewBudget.groupFiles, expanded[group.id] === true);
        return (
          <section key={group.id} className="overview-group" data-group={group.id} aria-label={group.label}>
            <h3>
              <button
                type="button"
                className="overview-toggle"
                aria-expanded={open}
                onClick={() => setToggled({ ...toggled, [group.id]: !open })}
              >
                {group.label}
              </button>{' '}
              <button type="button" className="count-link" data-count={group.id} onClick={onOpenDiff} title="Open the full inventory in Diff">
                {plural(group.count, 'file')}
              </button>
            </h3>
            {open && (
              <>
                <ul className="overview-files">
                  {files.shown.map((file) => {
                    const symbols = visibleItems(symbolsByPath.get(file.path) ?? [], overviewBudget.fileSymbols, expanded[group.id] === true);
                    return (
                      <li key={file.path}>
                        <span className={`status status-${file.status}`}>{statusLabels[file.status]}</span>{' '}
                        <button type="button" className="path-button" onClick={() => onSelectPath(file.path)}>
                          <code>{file.path}</code>
                        </button>
                        {symbols.shown.length > 0 && (
                          <ul className="overview-symbols" aria-label={`Changed symbols in ${file.path}`}>
                            {symbols.shown.map((symbol) => (
                              <li key={symbol.id}>
                                <code>{symbol.name}</code> <span className="impact-note">{symbol.side === 'removed' ? `removed ${symbol.kind}` : symbol.kind}</span>
                              </li>
                            ))}
                            {symbols.hidden > 0 && <li className="impact-note">{plural(symbols.hidden, 'more symbol')} not shown</li>}
                          </ul>
                        )}
                      </li>
                    );
                  })}
                </ul>
                {files.hidden > 0 && (
                  <button type="button" className="overview-expand" onClick={() => setExpanded({ ...expanded, [group.id]: true })}>
                    Show {files.hidden} more {files.hidden === 1 ? 'file' : 'files'}
                  </button>
                )}
              </>
            )}
          </section>
        );
      })}
      <p className={`overview-coverage coverage-${report.coverage.state}`} data-coverage={report.coverage.state}>
        <strong>Coverage:</strong> {report.coverage.sentence}
      </p>
    </div>
  );
}

function OverviewPanel({
  overview,
  onOpenDiff,
  onSelectPath,
}: {
  overview?: Loadable<OverviewResult>;
  onOpenDiff: () => void;
  onSelectPath: (path: string) => void;
}) {
  if (!overview) return <p>Select a merged PR to see what landed.</p>;
  if (overview.state === 'loading') return <p role="status">Reading the overview…</p>;
  if (overview.state === 'error') {
    return (
      <div className="unavailable" role="status">
        <strong>Overview unavailable</strong>
        <p>The overview service could not be reached.</p>
      </div>
    );
  }
  if (overview.value.state === 'unavailable') {
    return (
      <div className="unavailable" role="status">
        <strong>Overview unavailable</strong>
        <p>{overview.value.reason}</p>
      </div>
    );
  }
  const report = overview.value;
  return <OverviewGroups key={`${report.repository}:${report.merge}`} report={report} onOpenDiff={onOpenDiff} onSelectPath={onSelectPath} />;
}

function LandedMap({
  repository,
  merge,
  inventory,
  selectedPath,
  onSelectPath,
  impact,
  onSelectEdge,
}: {
  repository?: RepositorySummary;
  merge?: MergeRecord;
  inventory?: Loadable<MergeInventory>;
  selectedPath?: string;
  onSelectPath: (path: string) => void;
  impact?: ImpactPathSelection;
  onSelectEdge: (index: number) => void;
}) {
  let body;
  if (impact) body = <ImpactPathMap selection={impact} onSelectEdge={onSelectEdge} />;
  else if (!repository || !merge || !inventory) body = null;
  else if (inventory.state === 'loading') body = <p role="status">Reading the changed paths…</p>;
  else if (inventory.state === 'error' || inventory.value.state === 'unavailable') {
    body = (
      <div className="unavailable" role="status">
        <strong>Graph unavailable</strong>
        <p>No landed files are highlighted because the comparison for this merge is unavailable.</p>
      </div>
    );
  } else if (!inventory.value.files.length) {
    body = <p role="status">The pinned revisions have identical trees, so no files are highlighted.</p>;
  } else body = (
      <FileGraphView
        repository={repository}
        files={inventory.value.files}
        selectedPath={selectedPath}
        onSelectPath={onSelectPath}
      />
    );

  return (
    <section className="panel map-area" aria-labelledby="map-heading">
      <h1 id="map-heading">Map</h1>
      <p>{merge ? `Merge scope: PR #${merge.number}` : 'No merge selected.'}</p>
      {body}
    </section>
  );
}

async function checkHealth(signal: AbortSignal) {
  const response = await fetch('/api/health', { signal });
  if (!response.ok || (await response.json()).status !== 'ok') throw new Error('API health check failed');
}

function AddRepository({
  repositories,
  onAdded,
}: {
  repositories: RepositorySummary[];
  onAdded: (id: string) => void;
}) {
  const [url, setUrl] = useState('');
  const [branch, setBranch] = useState('');
  const [attempt, setAttempt] = useState<{ phase: 'sending' | 'error' | 'sent'; id?: string; error?: string }>();

  const submit = async (nextUrl: string, nextBranch: string) => {
    setAttempt({ phase: 'sending' });
    try {
      const added = await addRepository(nextUrl.trim(), nextBranch.trim());
      setAttempt({ phase: 'sent', id: added.id });
      onAdded(added.id);
    } catch (error) {
      setAttempt({ phase: 'error', error: error instanceof Error ? error.message : 'The repository could not be added.' });
    }
  };
  const onSubmit = (event: FormEvent) => {
    event.preventDefault();
    void submit(url, branch);
  };

  const added = attempt?.id ? repositories.find((candidate) => candidate.id === attempt.id) : undefined;
  let state;
  if (attempt?.phase === 'sending') state = <p role="status">Adding the repository…</p>;
  else if (attempt?.phase === 'error' || added?.status === 'failed') {
    state = (
      <div className="add-repository-failed" role="alert">
        <strong>Import failed</strong>
        <p>{attempt?.phase === 'error' ? attempt.error : (added?.failureReason ?? 'The import failed.')}</p>
        <button type="button" onClick={() => void submit(url, branch)}>
          Retry
        </button>
      </div>
    );
  } else if (attempt?.phase === 'sent' && (!added || added.status === 'queued' || added.status === 'importing')) {
    state = <p role="status">Importing {attempt.id}…</p>;
  } else if (added) {
    state = (
      <p role="status">
        {added.id} is ready{added.status === 'partial' && added.failureReason ? `. ${added.failureReason}` : '.'}
      </p>
    );
  }

  return (
    <details className="add-repository">
      <summary>Add repository</summary>
      <div className="add-repository-panel">
      <form onSubmit={onSubmit}>
        <label>
          Repository URL
          <input
            type="url"
            required
            placeholder="https://github.com/owner/name"
            value={url}
            onChange={(event) => setUrl(event.target.value)}
          />
        </label>
        <label>
          Branch (optional)
          <input type="text" placeholder="default branch" value={branch} onChange={(event) => setBranch(event.target.value)} />
        </label>
        <button type="submit" disabled={attempt?.phase === 'sending'}>
          Add
        </button>
      </form>
      {state}
      </div>
    </details>
  );
}

function CitationSource({ repository, citation }: { repository: RepositorySummary; citation: Citation }) {
  const range = { start: citation.startLine, end: citation.endLine };
  const source = useLoad(
    (signal) => readSource(repository, citation.revision, citation.path, range, signal),
    `citation:${repository.id}:${citation.revision}:${citation.path}:${range.start}:${range.end}`,
  );
  return (
    <section className="edge-source citation-source" aria-label="Cited source">
      <h3>
        <code>{citationLabel(citation)}</code>
      </h3>
      {!source || source.state === 'loading' ? (
        <p role="status">Reading the source…</p>
      ) : source.state === 'error' ? (
        <p role="status">The source for this citation is unavailable.</p>
      ) : (
        <table className="hunk">
          <tbody>
            {source.value.lines.map((line) => (
              <tr key={line.number} className="line line-span">
                <td className="line-number">{line.number}</td>
                <td className="line-text">
                  <code>{line.text}</code>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </section>
  );
}

interface ChatTurn {
  question: string;
  result: Loadable<ChatReply>;
}

function ChatPanel({
  repository,
  merge,
  path,
  onFocusImpact,
}: {
  repository?: RepositorySummary;
  merge?: number;
  path?: string;
  onFocusImpact: (selection: ImpactSelection) => void;
}) {
  const [turns, setTurns] = useState<ChatTurn[]>([]);
  const [draft, setDraft] = useState('');
  const [open, setOpen] = useState<{ turn: number; citation: number }>();

  const ask = (event: FormEvent) => {
    event.preventDefault();
    const question = draft.trim();
    if (!repository || !question) return;
    const index = turns.length;
    const update = (result: Loadable<ChatReply>) =>
      setTurns((previous) => previous.map((turn, position) => (position === index ? { ...turn, result } : turn)));
    setTurns([...turns, { question, result: { state: 'loading' } }]);
    setDraft('');
    setOpen(undefined);
    askQuestion(repository, question, { ...(merge ? { merge } : {}), ...(path ? { path } : {}) }, new AbortController().signal)
      .then((value) => update({ state: 'ready', value }))
      .catch(() => update({ state: 'error' }));
  };

  const openCitation = (turn: number, citation: Citation) => {
    setOpen({ turn, citation: citation.id });
    const focus = citationImpact(citation);
    if (focus) onFocusImpact(focus);
  };

  return (
    <>
      <p className="chat-scope">
        Scope: {repository ? repository.id : 'no repository'}
        {merge ? ` · PR #${merge}` : ' · no PR selected'}
        {path ? ` · ${path}` : ''}
      </p>
      <ol className="chat-turns" aria-label="Conversation">
        {turns.map((turn, index) => (
          <li key={index} className="chat-turn">
            <p className="chat-question">{turn.question}</p>
            {turn.result.state === 'loading' ? (
              <p role="status">Reading the source…</p>
            ) : turn.result.state === 'error' ? (
              <p role="status">The question could not be answered.</p>
            ) : (
              <div className="chat-answer">
                {turn.result.value.sentences.map((sentence, position) => (
                  <p key={position} className="chat-sentence">
                    {stripCitationMarkers(sentence.text)}{' '}
                    {sentence.citations.map((id) => {
                      const citation = turn.result.state === 'ready' ? turn.result.value.citations.find((entry) => entry.id === id) : undefined;
                      if (!citation) return null;
                      return (
                        <button
                          key={id}
                          type="button"
                          className="citation"
                          aria-pressed={open?.turn === index && open.citation === id}
                          title={`Open ${citation.symbol} at ${citation.shortRevision}`}
                          onClick={() => openCitation(index, citation)}
                        >
                          <code>{citationLabel(citation)}</code>
                        </button>
                      );
                    })}
                  </p>
                ))}
                {turn.result.value.unverified.length > 0 && (
                  <ul className="chat-unverified" aria-label="Not verified">
                    {turn.result.value.unverified.map((note) => (
                      <li key={note}>Not verified: {note}</li>
                    ))}
                  </ul>
                )}
                {repository && open?.turn === index && (
                  <CitationSource
                    repository={repository}
                    citation={turn.result.value.citations.find((entry) => entry.id === open.citation)!}
                  />
                )}
              </div>
            )}
          </li>
        ))}
      </ol>
      <form onSubmit={ask}>
        <label className="filter" htmlFor="chat-input">
          Ask about {merge ? 'this merge' : 'this repository'}
        </label>
        <textarea
          id="chat-input"
          rows={3}
          disabled={!repository}
          value={draft}
          maxLength={1000}
          placeholder="Ask a question about the code"
          onChange={(event) => setDraft(event.target.value)}
          onKeyDown={(event) => {
            if (submitsOnKey(event.key, event.shiftKey, event.nativeEvent.isComposing)) {
              event.preventDefault();
              event.currentTarget.form?.requestSubmit();
            }
          }}
        />
        <button type="submit" disabled={!repository || !draft.trim()}>
          Ask
        </button>
      </form>
      <p id="chat-note" className="chat-note">
        Every answer sentence cites source lines at a pinned revision.
      </p>
    </>
  );
}

function Workspace() {
  const [selection, select] = useSelection();
  const health = useLoad(checkHealth, 'health');
  const [pendingList, setPendingList] = useState(false);
  const [repositories, reloadRepositories] = usePolled(listRepositories, 'repositories', pendingList);
  const repositoryList = repositories?.state === 'ready' ? repositories.value : [];
  const anyPending = repositoryList.some((candidate) => isPending(candidate.status));
  if (anyPending !== pendingList) setPendingList(anyPending);
  const repository: RepositorySummary | undefined =
    repositoryList.find((candidate) => candidate.id === selection.repository) ?? repositoryList[0];

  const [merges] = usePolled(
    repository && ((signal) => listMerges(repository, signal)),
    `merges:${repository?.id}`,
    isPending(repository?.status),
    repository?.status,
  );
  const merge =
    merges?.state === 'ready' ? merges.value.find((candidate) => candidate.number === selection.merge) : undefined;
  const inventory = useLoad(
    repository && merge && ((signal) => readInventory(repository, merge.number, signal)),
    `inventory:${repository?.id}:${merge?.number}`,
  );

  const scope = fileSelectionScope(repository?.id, merge?.number);
  const selectedPath = resolveSelectedPath(
    selection.path ? { scope, path: selection.path } : undefined,
    scope,
    inventory?.state === 'ready' && inventory.value.state !== 'unavailable' ? inventory.value.files : undefined,
  );

  const selectPath = (path: string) => {
    if (path !== selection.path) select({ repository: repository?.id, merge: merge?.number, path });
  };
  const [leftTab, setLeftTab] = useState(() => (selection.merge ? 'explorer' : 'merges'));
  const [reportTab, setReportTab] = useState('overview');
  const [dockOpen, setDockOpen] = useState(true);
  const [pickedImpact, setPickedImpact] = useState<{ scope: string; value: ImpactSelection }>();
  const [expansion, setExpansion] = useState<{ scope: string; endpoint: string; depth: number }>();
  const impactSelection = pickedImpact?.scope === scope ? pickedImpact.value : undefined;
  const chooseImpact = (value: ImpactSelection) => setPickedImpact({ scope, value });
  const expanded = expansion?.scope === scope ? expansion : undefined;
  const overview = useLoad(
    repository && merge && reportTab === 'overview' ? (signal) => readOverview(repository, merge.number, signal) : undefined,
    `overview:${reportTab === 'overview'}:${repository?.id}:${merge?.number}`,
  );
  const impact = useLoad(
    repository && merge && reportTab === 'impact'
      ? (signal) => readImpact(repository, merge.number, signal, expanded ? { depth: expanded.depth, endpoint: expanded.endpoint } : {})
      : undefined,
    `impact:${reportTab === 'impact'}:${repository?.id}:${merge?.number}:${expanded?.endpoint ?? ''}:${expanded?.depth ?? ''}`,
  );
  const resolvedImpact = resolveImpactSelection(
    impactSelection,
    impact?.state === 'ready' && impact.value.state === 'available' ? impact.value.findings : undefined,
  );
  const selectFromExplorer = (path: string) => {
    selectPath(path);
    setReportTab('diff');
    setDockOpen(true);
  };
  const selectedStatus =
    inventory?.state === 'ready' && inventory.value.state === 'available'
      ? inventory.value.files.find((file) => file.path === selectedPath)?.status
      : undefined;

  let report;
  if (!selection.merge) report = <p>Select a merged PR to see its landed files.</p>;
  else if (merges?.state !== 'ready') report = <p role="status">Loading the selected merge…</p>;
  else if (!merge) report = <p role="status">PR #{selection.merge} is not a recorded merge for this repository.</p>;
  else if (inventory) report = <DiffInventory merge={merge} inventory={inventory} selectedPath={selectedPath} onSelectPath={selectPath} />;

  return (
    <>
      <header>
        <span className="brand">Repo Master</span>
        <label className="repository-picker">
          Repository
          <select
            value={repository?.id ?? ''}
            disabled={!repositoryList.length}
            onChange={(event) => select({ repository: event.target.value })}
          >
            {!repositoryList.length && (
              <option value="">{repositories?.state === 'error' ? 'Unavailable' : 'Loading…'}</option>
            )}
            {repositoryList.map((candidate) => (
              <option key={candidate.id} value={candidate.id}>
                {candidate.id} · {candidate.defaultBranch}
                {candidate.status === 'ready' ? '' : ` · ${candidate.status}`}
              </option>
            ))}
          </select>
        </label>
        <AddRepository
          repositories={repositoryList}
          onAdded={(id) => {
            select({ repository: id });
            reloadRepositories();
          }}
        />
        <span className="api-status" role="status">
          {health?.state === 'ready' ? 'API connected' : health?.state === 'error' ? 'API unavailable' : 'Connecting to the API…'}
        </span>
      </header>
      <div className="workspace">
        <aside className="panel left-panel" aria-label="Repository navigation">
          <Tabs
            label="Navigation"
            idPrefix="left"
            active={leftTab}
            onChange={setLeftTab}
            tabs={[
              {
                id: 'explorer',
                label: 'Explorer',
                content: (
                  <Explorer
                    repository={repository}
                    merge={merge}
                    inventory={inventory}
                    selectedPath={selectedPath}
                    onSelectPath={selectFromExplorer}
                  />
                ),
              },
              {
                id: 'merges',
                label: 'Merged PRs',
                content: (
                  <MergedPrs
                    merges={merges}
                    repository={repository}
                    selected={merge?.number}
                    onSelect={(number) => select({ repository: repository?.id, merge: number })}
                  />
                ),
              },
            ]}
          />
        </aside>
        <main className={`center${dockOpen ? ' dock-open' : ''}`}>
          <LandedMap
            repository={repository}
            merge={merge}
            inventory={inventory}
            selectedPath={selectedPath}
            onSelectPath={selectPath}
            impact={reportTab === 'impact' ? resolvedImpact : undefined}
            onSelectEdge={(edge) => impactSelection && chooseImpact({ ...impactSelection, edge })}
          />
          <section className={`panel report dock${dockOpen ? ' is-open' : ''}`} aria-label="Report dock">
            <button
              type="button"
              className="dock-toggle"
              aria-expanded={dockOpen}
              aria-controls={`report-${reportTab}-panel`}
              onClick={() => setDockOpen(!dockOpen)}
            >
              {dockOpen ? 'Collapse report' : 'Expand report'}
            </button>
            <div className="dock-tabs">
              <Tabs
                label="Report"
                idPrefix="report"
                active={reportTab}
                onChange={(id) => {
                  setReportTab(id);
                  setDockOpen(true);
                }}
                tabs={[
                  {
                    id: 'overview',
                    label: 'Overview',
                    content: (
                      <OverviewPanel
                        overview={repository && merge ? overview : undefined}
                        onOpenDiff={() => {
                          setReportTab('diff');
                          setDockOpen(true);
                        }}
                        onSelectPath={selectFromExplorer}
                      />
                    ),
                  },
                  {
                    id: 'impact',
                    label: 'Impact',
                    content: (
                      <ImpactPanel
                        repository={repository!}
                        impact={repository && merge ? impact : undefined}
                        selection={impactSelection}
                        resolved={resolvedImpact}
                        onSelect={chooseImpact}
                        onExpand={(endpoint) => setExpansion({ scope, endpoint, depth: 5 })}
                      />
                    ),
                  },
                  {
                    id: 'diff',
                    label: 'Diff',
                    content: (
                      <>
                        {report}
                        {repository && merge && selectedPath && (
                          <FileHunks repository={repository} merge={merge} path={selectedPath} status={selectedStatus} />
                        )}
                      </>
                    ),
                  },
                ]}
              />
            </div>
          </section>
        </main>
        <aside className="panel chat" aria-labelledby="chat-heading">
          <h2 id="chat-heading">Chat</h2>
          <ChatPanel
            key={`${repository?.id}:${merge?.number}:${selectedPath ?? ''}`}
            repository={repository}
            merge={merge?.number}
            path={selectedPath}
            onFocusImpact={(focus) => {
              chooseImpact(focus);
              setReportTab('impact');
              setDockOpen(true);
            }}
          />
        </aside>
      </div>
    </>
  );
}

const root = document.getElementById('root');
if (!root) throw new Error('Workspace root is missing');
createRoot(root).render(<Workspace />);
