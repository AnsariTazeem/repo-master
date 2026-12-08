import { useRef, useState, type CSSProperties } from 'react';
import {
  findMerge,
  requestOlderMerges,
  listRepositories,
  readImpact,
  readInventory,
  readOverview,
  type RepositorySummary,
} from './api.ts';
import { fileSelectionScope, resolveSelectedPath } from './file-graph.ts';
import { resolveImpactSelection, type ImpactSelection } from './impact-graph.ts';
import { useSelection, useLoad, usePolled } from './hooks.ts';
import { isPending, shortRevision } from './format.ts';
import { isIndexingState, isIndexPending } from './indexing.ts';
import { createRoot } from 'react-dom/client';
import { checkHealth } from './panels/repository.tsx';
import { DockResizer, DockToggle, PaneSelector, WorkspaceHeader, useTheme, useViewportWidth } from './panels/shell.tsx';
import { dockLimits, visiblePane, type Pane } from './workspace-layout.ts';
import { DiffInventory, FileHunks } from './panels/diff.tsx';
import { Explorer } from './panels/navigation.tsx';
import { MergedPrs } from './panels/merged-prs.tsx';
import { ImpactPanel } from './panels/impact.tsx';
import { LandedMap } from './panels/landed-map.tsx';
import { OverviewPanel } from './panels/overview.tsx';
import { ChatPanel } from './panels/chat.tsx';
import { Tabs } from './panels/tabs.tsx';
import { Skeleton } from './panels/states.tsx';
import './style.css';

function Workspace() {
  const [selection, select] = useSelection();
  const [theme, toggleTheme] = useTheme();
  const width = useViewportWidth();
  const [chosenPane, setChosenPane] = useState<Pane>('map');
  const center = useRef<HTMLElement>(null);
  const [dockHeight, setDockHeight] = useState<number>(dockLimits.defaultHeight);
  const health = useLoad(checkHealth, 'health');
  const [pendingList, setPendingList] = useState(false);
  const [repositories, reloadRepositories] = usePolled(listRepositories, 'repositories', pendingList);
  const repositoryList = repositories?.state === 'ready' ? repositories.value : [];
  const anyPending = repositoryList.some((candidate) => isPending(candidate.status));
  if (anyPending !== pendingList) setPendingList(anyPending);
  const repository: RepositorySummary | undefined =
    repositoryList.find((candidate) => candidate.id === selection.repository) ?? repositoryList[0];

  const [selectedMerge] = usePolled(
    repository && selection.merge ? (signal) => findMerge(repository, selection.merge!, signal) : undefined,
    `merge:${repository?.id}:${selection.merge}`,
    isPending(repository?.status),
    repository?.status,
    (found) => !!found && isIndexPending(found),
  );
  const merge = selectedMerge?.state === 'ready' ? selectedMerge.value : undefined;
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
  const [overview] = usePolled(
    repository && merge && reportTab === 'overview' ? (signal) => readOverview(repository, merge.number, signal) : undefined,
    `overview:${reportTab === 'overview'}:${repository?.id}:${merge?.number}`,
    false,
    '',
    isIndexingState,
  );
  const [impact] = usePolled(
    repository && merge && reportTab === 'impact'
      ? (signal) => readImpact(repository, merge.number, signal, expanded ? { depth: expanded.depth, endpoint: expanded.endpoint } : {})
      : undefined,
    `impact:${reportTab === 'impact'}:${repository?.id}:${merge?.number}:${expanded?.endpoint ?? ''}:${expanded?.depth ?? ''}`,
    false,
    '',
    isIndexingState,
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
  else if (selectedMerge?.state !== 'ready') report = <Skeleton label="Loading the selected merge…" rows={3} />;
  else if (!merge) report = <p role="status">PR #{selection.merge} is not a recorded merge for this repository.</p>;
  else if (inventory) report = <DiffInventory merge={merge} inventory={inventory} selectedPath={selectedPath} onSelectPath={selectPath} />;

  return (
    <>
      <WorkspaceHeader
        repositories={repositoryList}
        loaded={repositories?.state}
        repository={repository}
        health={health?.state}
        theme={theme}
        onTheme={toggleTheme}
        onSelect={(id) => select({ repository: id })}
        onAdded={(id) => {
          select({ repository: id });
          reloadRepositories();
        }}
      />
      <div className="workspace" data-pane={visiblePane(chosenPane, width)}>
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
                    repository={repository}
                    selected={selection.merge}
                    fileCount={inventory?.state === 'ready' && inventory.value.state === 'available' ? inventory.value.files.length : undefined}
                    onSelect={(number) => select({ repository: repository?.id, merge: number })}
                    onLoadOlder={async () => {
                      if (repository) await requestOlderMerges(repository);
                      reloadRepositories();
                    }}
                  />
                ),
              },
            ]}
          />
        </aside>
        <main className={`center${dockOpen ? ' dock-open' : ''}`} ref={center} style={{ '--dock-height': `${dockHeight}px` } as CSSProperties}>
          <div className="map-bar">
            {repository ? (
              <>
                <span className="map-bar-repo">{repository.id}</span>
                {merge && (
                  <>
                    <span className="map-bar-pr">#{merge.number}</span>
                    {merge.title && <span className="map-bar-title">{merge.title}</span>}
                    <code className="map-bar-range">
                      {shortRevision(merge.before)}..{shortRevision(merge.landed)}
                    </code>
                  </>
                )}
              </>
            ) : (
              <span className="map-bar-repo">No repository</span>
            )}
          </div>
          <LandedMap
            repository={repository}
            merge={merge}
            inventory={inventory}
            selectedPath={selectedPath}
            onSelectPath={selectPath}
            onSelectRepositoryPath={selectFromExplorer}
            impact={reportTab === 'impact' ? resolvedImpact : undefined}
            impactReport={reportTab === 'impact' && impact?.state === 'ready' && impact.value.state === 'available' ? impact.value : undefined}
            onOpenDiff={selectFromExplorer}
            onAskInChat={(path) => {
              selectPath(path);
              setChosenPane('chat');
              requestAnimationFrame(() => document.querySelector<HTMLTextAreaElement>('.chat textarea')?.focus());
            }}
            onSelectEdge={(edge) => impactSelection && chooseImpact({ ...impactSelection, edge })}
          />
          <section className={`panel report dock glass${dockOpen ? ' is-open' : ''}`} aria-label="Report dock">
            <DockResizer height={dockHeight} container={center} onChange={setDockHeight} />
            <DockToggle open={dockOpen} controls={`report-${reportTab}-panel`} onToggle={() => setDockOpen(!dockOpen)} />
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
      <PaneSelector active={chosenPane} onChange={setChosenPane} />
    </>
  );
}

const root = document.getElementById('root');
if (!root) throw new Error('Workspace root is missing');
createRoot(root).render(<Workspace />);
