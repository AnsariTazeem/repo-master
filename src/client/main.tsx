import { useEffect, useRef, useState, type FormEvent } from 'react';
import { createRoot } from 'react-dom/client';
import {
  addRepository,
  listMerges,
  listRepositories,
  readInventory,
  type MergeInventory,
  type MergeRecord,
  type RepositorySummary,
} from './api.ts';
import {
  buildFileGraph,
  fileGraphLayout,
  fileGraphNodeX,
  fileGraphWidth,
  fileSelectionScope,
  isSelectKey,
  keepSelectionInScope,
  scrollRowIntoView,
  resolveSelectedPath,
  type FileSelection,
} from './file-graph.ts';
import type { ChangedPath } from '../server/git/landed-changes.ts';
import './style.css';

interface Selection {
  repository?: string;
  merge?: number;
}

type Loadable<T> = { state: 'loading' } | { state: 'error' } | { state: 'ready'; value: T };

const statusLabels = { A: 'Added', D: 'Deleted', M: 'Modified', T: 'Type changed' } as const;

function readSelection(): Selection {
  const params = new URLSearchParams(window.location.search);
  const merge = params.get('merge');
  return {
    repository: params.get('repository') ?? undefined,
    merge: merge && /^[1-9]\d*$/.test(merge) ? Number(merge) : undefined,
  };
}

function writeSelection(selection: Selection) {
  const params = new URLSearchParams();
  if (selection.repository) params.set('repository', selection.repository);
  if (selection.merge) params.set('merge', String(selection.merge));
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
    body = (
      <ul className="merge-list">
        {merges.value.map((merge) => {
          const unready = merge.status === 'queued' || merge.status === 'importing' || merge.status === 'failed';
          const note = merge.status && mergeNotes[merge.status];
          return (
            <li key={merge.number}>
              <button
                type="button"
                aria-pressed={merge.number === selected}
                disabled={unready}
                onClick={() => onSelect(merge.number)}
              >
                <span className="merge-number">#{merge.number}</span>
                {!unready && (
                  <span className="merge-range">
                    {shortRevision(merge.before)} → {shortRevision(merge.landed)}
                  </span>
                )}
                {note && (
                  <span className={`merge-note merge-${merge.status}`} title={merge.reason ?? merge.label}>
                    {note}
                  </span>
                )}
                {merge.status === 'failed' && merge.reason && <span className="merge-reason">{merge.reason}</span>}
              </button>
            </li>
          );
        })}
      </ul>
    );
  }

  return (
    <nav className="panel merged-prs" aria-labelledby="merged-prs-heading">
      <h2 id="merged-prs-heading">Merged PRs</h2>
      {repository && isPending(repository.status) && merges?.state === 'ready' && !!merges.value.length && (
        <p role="status">Importing merged PRs…</p>
      )}
      {body}
    </nav>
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
}: {
  merge: MergeRecord;
  inventory: Loadable<MergeInventory>;
  selectedPath?: string;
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
                <code>{file.path}</code>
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
      <div className="graph-canvas">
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

function LandedMap({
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
  let body;
  if (!repository || !merge || !inventory) body = null;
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
    <main className="panel map-area" aria-labelledby="map-heading">
      <h1 id="map-heading">Map</h1>
      <p>{merge ? `Merge scope: PR #${merge.number}` : 'No merge selected.'}</p>
      {body}
    </main>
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
  const [fileSelection, setFileSelection] = useState<FileSelection>();
  if (keepSelectionInScope(fileSelection, scope) !== fileSelection) setFileSelection(undefined);
  const selectedPath = resolveSelectedPath(
    fileSelection,
    scope,
    inventory?.state === 'ready' && inventory.value.state !== 'unavailable' ? inventory.value.files : undefined,
  );

  let report;
  if (!selection.merge) report = <p>Select a merged PR to see its landed files.</p>;
  else if (merges?.state !== 'ready') report = <p role="status">Loading the selected merge…</p>;
  else if (!merge) report = <p role="status">PR #{selection.merge} is not a recorded merge for this repository.</p>;
  else if (inventory) report = <DiffInventory merge={merge} inventory={inventory} selectedPath={selectedPath} />;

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
        <MergedPrs
          merges={merges}
          repository={repository}
          selected={merge?.number}
          onSelect={(number) => select({ repository: repository?.id, merge: number })}
        />
        <LandedMap
          repository={repository}
          merge={merge}
          inventory={inventory}
          selectedPath={selectedPath}
          onSelectPath={(path) => setFileSelection({ scope, path })}
        />
        <section className="panel report" aria-labelledby="diff-tab">
          <div role="tablist" aria-label="Report">
            <button type="button" role="tab" id="diff-tab" aria-selected="true" aria-controls="diff-panel">
              Diff
            </button>
          </div>
          <div role="tabpanel" id="diff-panel" aria-labelledby="diff-tab">
            {report}
          </div>
        </section>
      </div>
    </>
  );
}

const root = document.getElementById('root');
if (!root) throw new Error('Workspace root is missing');
createRoot(root).render(<Workspace />);
