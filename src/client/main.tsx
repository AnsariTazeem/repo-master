import { useRef, useState } from 'react';
import {
  findMerge,
  requestOlderMerges,
  listRepositories,
  readHeadRevision,
  readImpact,
  readInventory,
  readOverview,
  type RepositorySummary,
} from './api.ts';
import { fileSelectionScope, resolveSelectedPath } from './file-graph.ts';
import { resolveImpactSelection } from './impact-graph.ts';
import { useLoad, usePolled } from './hooks.ts';
import { readSelection } from './selection-url.ts';
import { syncAddress } from './address-sync.ts';
import { useWorkspace, workspaceStore, type LeftTab, type ReportTab } from './store.ts';
import { isPending } from './format.ts';
import { isIndexingState, isIndexPending } from './indexing.ts';
import { createRoot } from 'react-dom/client';
import { checkHealth } from './panels/repository.tsx';
import { MapBar, PaneSelector, PaneToggle, WorkspaceHeader, usePaneShortcuts, useThemeEffect, useViewportWidth } from './panels/shell.tsx';
import { visiblePane } from './workspace-layout.ts';
import { DiffWorkspace } from './panels/diff.tsx';
import { ReportDock } from './panels/report-dock.tsx';
import { Explorer } from './panels/navigation.tsx';
import { MergedPrs } from './panels/merged-prs.tsx';
import { ImpactPanel } from './panels/impact.tsx';
import { LandedMap } from './panels/landed-map.tsx';
import { OverviewPanel } from './panels/overview.tsx';
import { ChatPanel } from './panels/chat.tsx';
import { StartPage } from './panels/start.tsx';
import { Tabs } from './panels/tabs.tsx';
import { ImportLine } from './panels/import-line.tsx';
import './style.css';

function Workspace() {
  const actions = workspaceStore().getState();
  const selection = useWorkspace((state) => state);
  const { leftTab, reportTab, dockOpen, dockClosed, dockHeight, leftOpen, rightOpen, compactPane, theme, impactSelection, impactExpansion: expanded, filters, mergeFocus } = selection;
  useThemeEffect();
  usePaneShortcuts();
  const width = useViewportWidth();
  const center = useRef<HTMLElement>(null);
  const health = useLoad(checkHealth, 'health');
  const [pendingList, setPendingList] = useState(false);
  const [repositories, reloadRepositories] = usePolled(listRepositories, 'repositories', pendingList);
  const repositoryList = repositories?.state === 'ready' ? repositories.value : [];
  const anyPending = repositoryList.some((candidate) => isPending(candidate.status));
  if (anyPending !== pendingList) setPendingList(anyPending);
  const repository: RepositorySummary | undefined = repositoryList.find((candidate) => candidate.id === selection.repository);
  const showStart = selection.adding || (!repository && (!selection.repository || (repositories?.state !== 'loading' && repositories !== undefined)));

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
    if (path !== selection.path) actions.selectPath(path);
  };
  const [overview] = usePolled(
    repository && merge && reportTab === 'overview' ? (signal) => readOverview(repository, merge.number, signal) : undefined,
    `overview:${reportTab === 'overview'}:${repository?.id}:${merge?.number}`,
    false,
    '',
    isIndexingState,
  );
  const [impact] = usePolled(
    repository && merge
      ? (signal) => readImpact(repository, merge.number, signal, expanded ? { depth: expanded.depth, endpoint: expanded.endpoint } : {})
      : undefined,
    `impact:${repository?.id}:${merge?.number}:${expanded?.endpoint ?? ''}:${expanded?.depth ?? ''}`,
    false,
    '',
    isIndexingState,
  );
  const resolvedImpact = resolveImpactSelection(
    impactSelection,
    impact?.state === 'ready' && impact.value.state === 'available' ? impact.value.findings : undefined,
  );
  const showDock = !!selection.merge && !dockClosed;
  const [headAttempt, setHeadAttempt] = useState(0);
  const head = useLoad(
    repository ? (signal) => readHeadRevision(repository, signal) : undefined,
    `head:${repository?.id}:${repository?.status}:${headAttempt}`,
  );
  const revision = merge?.landed ?? (head?.state === 'ready' ? head.value : undefined);
  const revisionState = selection.merge ? (selectedMerge?.state ?? 'loading') : (head?.state ?? 'loading');
  const findings = impact?.state === 'ready' && impact.value.state === 'available' ? impact.value.findings : undefined;
  const focusImpact = (focus: typeof impactSelection) => {
    actions.setImpactSelection(focus);
    actions.setReportTab('impact');
  };

  const header = (
    <WorkspaceHeader
        repositories={repositoryList}
        loaded={repositories?.state}
        repository={repository}
        health={health?.state}
        theme={theme}
        onTheme={actions.toggleTheme}
        onSelect={actions.selectRepository}
        adding={showStart}
        onAdd={actions.startAdding}
        leftOpen={leftOpen}
        rightOpen={rightOpen}
        onToggleLeft={actions.toggleLeft}
        onToggleRight={actions.toggleRight}
      />
  );
  if (showStart) {
    return (
      <>
        <StartPage repositories={repositoryList} loaded={repositories?.state} onAdded={reloadRepositories} onOpen={actions.selectRepository} />
      </>
    );
  }
  return (
    <div className="workspace-enter">
      {header}
      <ImportLine repository={repository} onChooseAnother={actions.startAdding} />
      <div
        className="workspace"
        data-pane={visiblePane(compactPane, width)}
        data-left={leftOpen ? 'open' : 'closed'}
        data-right={rightOpen ? 'open' : 'closed'}
      >
        <aside className="panel left-panel" id="left-pane" aria-label="Repository navigation">
          <div className="pane-header">
            <span>Navigation</span>
            <PaneToggle side="left" open={leftOpen} controls="left-pane" onToggle={actions.toggleLeft} />
          </div>
          <Tabs
            label="Navigation"
            idPrefix="left"
            active={leftTab}
            onChange={(id) => actions.setLeftTab(id as LeftTab)}
            tabs={[
              {
                id: 'explorer',
                label: 'Explorer',
                content: (
                  <Explorer
                    repository={repository}
                    merge={merge}
                    inventory={inventory}
                    head={head}
                    onRetry={() => setHeadAttempt((value) => value + 1)}
                    selectedPath={selectedPath}
                    onSelectPath={actions.openFile}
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
                    focus={mergeFocus}
                    onClearFocus={actions.clearMergeFocus}
                    onSelect={actions.selectMerge}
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
        <main className="center" ref={center}>
          <MapBar merge={merge} reportClosed={dockClosed} onShowReport={actions.openDock} />
          <LandedMap
            repository={repository}
            merge={merge}
            head={head}
            inventory={inventory}
            selectedPath={selectedPath}
            onSelectPath={selectPath}
            onClear={() => actions.selectPath(undefined)}
            onOpenDiff={actions.openFile}
            onAskInChat={(path) => {
              selectPath(path);
              actions.setCompactPane('chat');
              if (!rightOpen) actions.toggleRight();
              requestAnimationFrame(() => document.querySelector<HTMLTextAreaElement>('.chat textarea')?.focus());
            }}
            revision={revision}
            revisionState={revisionState}
            findings={findings}
            impactSelection={impactSelection}
            onSelectImpact={focusImpact}
            onMergesFor={actions.showMergesFor}
          />
          {showDock && (
            <ReportDock
              merge={merge}
              number={selection.merge!}
              open={dockOpen}
              height={dockHeight}
              container={center}
              tab={reportTab}
              onTab={(id) => actions.setReportTab(id as ReportTab)}
              onToggle={actions.toggleDock}
              onClose={actions.closeDock}
              onResize={(height) => actions.setDockHeight(height, center.current?.clientHeight ?? 0)}
              tabs={[
                {
                  id: 'overview',
                  label: 'Overview',
                  content: (
                    <OverviewPanel
                      overview={repository && merge ? overview : undefined}
                      downstream={impact?.state === 'ready' && impact.value.state === 'available' ? impact.value.summary.dependents : undefined}
                      onOpenDiff={() => actions.setReportTab('diff')}
                      onOpenImpact={() => actions.setReportTab('impact')}
                      onSelectPath={actions.openFile}
                    />
                  ),
                },
                {
                  id: 'impact',
                  label: 'Impact',
                  content: (
                    <ImpactPanel
                      repository={repository!}
                      filters={filters}
                      impact={repository && merge ? impact : undefined}
                      selection={impactSelection}
                      resolved={resolvedImpact}
                      onSelect={focusImpact}
                      onExpand={(endpoint) => actions.setImpactExpansion({ endpoint, depth: 5 })}
                      onFocus={actions.focusOnMap}
                    />
                  ),
                },
                {
                  id: 'diff',
                  label: 'Diff',
                  content: (
                    <DiffWorkspace repository={repository} merge={merge} inventory={inventory} selectedPath={selectedPath} onSelectPath={selectPath} filters={filters} />
                  ),
                },
              ]}
            />
          )}
        </main>
        <aside className="panel chat" id="right-pane" aria-labelledby="chat-heading">
          <h2 id="chat-heading">
            Chat
            <PaneToggle side="right" open={rightOpen} controls="right-pane" onToggle={actions.toggleRight} />
          </h2>
          <ChatPanel
            key={`${repository?.id}:${merge?.number}:${selectedPath ?? ''}`}
            repository={repository}
            merge={merge?.number}
            path={selectedPath}
            onFocusImpact={(focus) => {
              actions.setImpactSelection(focus);
              actions.setReportTab('impact');
            }}
          />
        </aside>
      </div>
      <PaneSelector active={compactPane} onChange={actions.setCompactPane} />
    </div>
  );
}

const root = document.getElementById('root');
if (!root) throw new Error('Workspace root is missing');
const store = workspaceStore(readSelection(window.location.search));
syncAddress(store);
createRoot(root).render(<Workspace />);
