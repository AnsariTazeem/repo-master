import { useEffect, useState } from 'react';
import { createRoot } from 'react-dom/client';
import {
  listMerges,
  listRepositories,
  readInventory,
  type MergeInventory,
  type MergeRecord,
  type RepositorySummary,
} from './api.ts';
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

const shortRevision = (revision: string) => revision.slice(0, 12);

function MergedPrs({
  merges,
  selected,
  onSelect,
}: {
  merges: Loadable<MergeRecord[]> | undefined;
  selected?: number;
  onSelect: (merge: number) => void;
}) {
  let body;
  if (!merges || merges.state === 'loading') body = <p role="status">Loading merged PRs…</p>;
  else if (merges.state === 'error') body = <p role="status">Merged PRs are unavailable.</p>;
  else if (!merges.value.length) body = <p>No merged PRs are recorded for this repository.</p>;
  else {
    body = (
      <ul className="merge-list">
        {merges.value.map((merge) => (
          <li key={merge.number}>
            <button
              type="button"
              aria-pressed={merge.number === selected}
              onClick={() => onSelect(merge.number)}
            >
              <span className="merge-number">#{merge.number}</span>
              <span className="merge-range">
                {shortRevision(merge.before)} → {shortRevision(merge.landed)}
              </span>
            </button>
          </li>
        ))}
      </ul>
    );
  }

  return (
    <nav className="panel merged-prs" aria-labelledby="merged-prs-heading">
      <h2 id="merged-prs-heading">Merged PRs</h2>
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

function DiffInventory({ merge, inventory }: { merge: MergeRecord; inventory: Loadable<MergeInventory> }) {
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
        <tbody>
          {inventory.value.files.map((file) => (
            <tr key={file.path}>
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

async function checkHealth(signal: AbortSignal) {
  const response = await fetch('/api/health', { signal });
  if (!response.ok || (await response.json()).status !== 'ok') throw new Error('API health check failed');
}

function Workspace() {
  const [selection, select] = useSelection();
  const health = useLoad(checkHealth, 'health');
  const repositories = useLoad(listRepositories, 'repositories');
  const repositoryList = repositories?.state === 'ready' ? repositories.value : [];
  const repository: RepositorySummary | undefined =
    repositoryList.find((candidate) => candidate.id === selection.repository) ?? repositoryList[0];

  const merges = useLoad(repository && ((signal) => listMerges(repository, signal)), `merges:${repository?.id}`);
  const merge =
    merges?.state === 'ready' ? merges.value.find((candidate) => candidate.number === selection.merge) : undefined;
  const inventory = useLoad(
    repository && merge && ((signal) => readInventory(repository, merge.number, signal)),
    `inventory:${repository?.id}:${merge?.number}`,
  );

  let report;
  if (!selection.merge) report = <p>Select a merged PR to see its landed files.</p>;
  else if (merges?.state !== 'ready') report = <p role="status">Loading the selected merge…</p>;
  else if (!merge) report = <p role="status">PR #{selection.merge} is not a recorded merge for this repository.</p>;
  else if (inventory) report = <DiffInventory merge={merge} inventory={inventory} />;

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
              </option>
            ))}
          </select>
        </label>
        <span className="api-status" role="status">
          {health?.state === 'ready' ? 'API connected' : health?.state === 'error' ? 'API unavailable' : 'Connecting to the API…'}
        </span>
      </header>
      <div className="workspace">
        <MergedPrs
          merges={merges}
          selected={merge?.number}
          onSelect={(number) => select({ repository: repository?.id, merge: number })}
        />
        <main className="panel map-area" aria-labelledby="map-heading">
          <h1 id="map-heading">Map</h1>
          <p>{merge ? `Merge scope: PR #${merge.number}` : 'No merge selected.'}</p>
        </main>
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
