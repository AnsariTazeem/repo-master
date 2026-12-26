import { useEffect, useRef, useState, type CSSProperties } from 'react';
import {
  requestOlderMerges,
  readCollection,
  readHeadRevision,
  readImpact,
  type RepositorySummary,
} from './api.ts';
import { fileSelectionScope, resolveSelectedPath } from './file-graph.ts';
import { resolveImpactSelection } from './impact-graph.ts';
import { useLoad, usePolled } from './hooks.ts';
import { expireRepositoryAccess, repositoryAccessCurrent, subscribeRepositoryAccessLoss } from './repository-access.ts';
import { useSelectedMerge } from './use-selected-merge.ts';
import { selectionAddress } from './selection-url.ts';
import { mountWorkspace, WorkspaceLoading } from './workspace-entry.tsx';
import { isLinkedTarget } from './linked-repository.ts';
import { useWorkspace, workspaceStore, type LeftTab, type ReportTab } from './store.ts';
import { isPending } from './format.ts';
import { isIndexingState } from './indexing.ts';
import { checkHealth } from './panels/repository.tsx';
import { DockClose, MapBar, DockResizer, DockToggle, PaneSelector, NavigationToggle, RepositoryContext, WorkspaceHeader, usePaneShortcuts, useViewportWidth } from './panels/shell.tsx';
import { compactBreakpoint, visiblePane } from './workspace-layout.ts';
import { DiffInventory, FileHunks } from './panels/diff.tsx';
import { Explorer } from './panels/navigation.tsx';
import { MergedPrs } from './panels/merged-prs.tsx';
import { ImpactPanel } from './panels/impact.tsx';
import { LandedMap } from './panels/landed-map.tsx';
import { OverviewPanel } from './panels/overview.tsx';
import { citationImpact } from './chat-view.ts';
import { ChatPanel, type ChatHandle } from './panels/chat.tsx';
import { ChatDisclosure } from './panels/chat-disclosure.tsx';
import { StartPage, OpenMissingMerge } from './panels/start.tsx';
import { Tabs } from './panels/tabs.tsx';
import { ImportLine } from './panels/import-line.tsx';
import { MergeSelectionNotice } from './panels/states.tsx';
import './style.css';
import './workspace-shell.css';
import './map-chrome.css';
import './report-workspace.css';

function Workspace() {
  const [epoch,setEpoch]=useState(0);
  useEffect(()=>{
    const unsubscribe=subscribeRepositoryAccessLoss((id)=>{
      const current=workspaceStore().getState();
      if(current.repository?.toLowerCase()!==id)return;
      // Keep only the saved address, not the previous report/file/impact.
      // Remount tears down existing map, chat, request effects and local views.
      current.openFromStart(current.repository);
      setEpoch(n=>n+1);
    });
    const verifyClock=()=>expireRepositoryAccess();
    window.addEventListener('focus',verifyClock);
    document.addEventListener('visibilitychange',verifyClock);
    return ()=>{unsubscribe();window.removeEventListener('focus',verifyClock);document.removeEventListener('visibilitychange',verifyClock);};
  },[]);
  return <WorkspaceSession key={epoch}/>;
}

function WorkspaceSession() {
  const actions = workspaceStore().getState();
  const selection = useWorkspace((state) => state);
  const { leftTab, reportTab, dockOpen, dockClosed, dockHeight, leftOpen, rightOpen, compactPane, impactSelection, impactExpansion: expanded } = selection;
  usePaneShortcuts();
  const width = useViewportWidth();
  const center = useRef<HTMLElement>(null);
  const [dockSizedByReader, setDockSizedByReader] = useState(false);
  const chat = useRef<ChatHandle>(null);
  const health = useLoad(checkHealth, 'health');
  const [pendingList, setPendingList] = useState(false);
  const [repositories, reloadRepositories] = usePolled(readCollection, 'repositories', pendingList);
  const repositoryList = repositories?.state === 'ready' ? repositories.value.repositories.filter(repositoryAccessCurrent) : [];
  const savedAddresses = repositories?.state === 'ready' ? repositories.value.savedAddresses : [];
  const anyPending = repositoryList.some((candidate) => isPending(candidate.status));
  if (anyPending !== pendingList) setPendingList(anyPending);
  // Use the accepted POST response while the visitor's repository list refreshes.
  const [accepted, setAccepted] = useState<RepositorySummary>();
  const selectedId = selection.repository?.toLowerCase();
  const repository = repositoryList.find((candidate) => candidate.id.toLowerCase() === selectedId)
    ?? (accepted && accepted.id.toLowerCase() === selectedId && repositoryAccessCurrent(accepted) ? accepted : undefined);
  // Passive collection checks never renew server proof or enqueue work. They
  // discover earlier sticky revocation while an existing workspace is visible.
  useEffect(()=>{
    if(!repository?.accessScope)return;
    const timer=setInterval(reloadRepositories,15_000);
    return ()=>clearInterval(timer);
  },[repository?.id,repository?.accessScope]);
  const showStart = selection.adding || (!repository && (!selection.repository || (repositories?.state !== 'loading' && repositories !== undefined)));

  const { merge, status, retry, viewPaused, retryView, inventory, overview, impact: viewImpact, summary } =
    useSelectedMerge(repository, selection.merge, selection.mergeLookup === 'exact');

  const scope = fileSelectionScope(repository?.id, merge?.number);
  const selectedPath = resolveSelectedPath(
    selection.path ? { scope, path: selection.path } : undefined,
    scope,
    inventory?.state === 'ready' && inventory.value.state !== 'unavailable' ? inventory.value.files : undefined,
  );

  const selectPath = (path: string) => {
    if (path !== selection.path) actions.selectPath(path);
  };
  const focusChat = (path?: string) => {
    if (path) selectPath(path);
    actions.setCompactPane('chat');
    if (!rightOpen) actions.toggleRight();
    chat.current?.focusSelection();
  };
  // A deeper look at one endpoint is a separate request; the default impact comes with the view.
  const [expandedImpact] = usePolled(
    repository && merge && expanded ? (signal) => readImpact(repository, merge.number, signal, { depth: expanded.depth, endpoint: expanded.endpoint }) : undefined,
    `impact:${repository?.id}:${merge?.number}:${expanded?.endpoint ?? ''}:${expanded?.depth ?? ''}`,
    false,
    '',
    isIndexingState,
  );
  const impact = expanded ? expandedImpact : viewImpact;
  const resolvedImpact = resolveImpactSelection(
    impactSelection,
    impact?.state === 'ready' && impact.value.state === 'available' ? impact.value.findings : undefined,
  );
  const selectedStatus =
    inventory?.state === 'ready' && inventory.value.state === 'available'
      ? inventory.value.files.find((file) => file.path === selectedPath)?.status
      : undefined;

  const showDock = !!selection.merge && !dockClosed;
  const [headAttempt, setHeadAttempt] = useState(0);
  const head = useLoad(
    repository ? (signal) => readHeadRevision(repository, signal) : undefined,
    `head:${repository?.id}:${repository?.status}:${headAttempt}`,
  );
  const mergeNotice = status && (status.kind === 'not-recorded' && repository && selection.mergeLookup === 'exact'
    ? <OpenMissingMerge key={`${repository.id}:${status.number}`} repository={repository} number={status.number} onOpened={retry} />
    : <MergeSelectionNotice status={status} onRetry={retry} />);
  const report = mergeNotice ?? (merge && inventory
    ? <DiffInventory merge={merge} inventory={inventory} selectedPath={selectedPath} onSelectPath={selectPath} />
    : <p>Select a merged PR to see its landed files.</p>);

  const header = <WorkspaceHeader
    repositories={repositoryList} loaded={repositories?.state} repository={repository}
    onSelect={actions.selectRepository} adding={showStart} onAdd={actions.startAdding}
  />;
  if (showStart) {
    const linked = !selection.adding && selection.repository ? { repository: selection.repository, merge: selection.merge, report: selection.report, path: selection.path } : undefined;
    return <StartPage key={selectionAddress(linked ?? {})} compact={width <= 380} linked={linked} repositories={repositoryList} savedAddresses={savedAddresses} loaded={repositories?.state}
      onAdded={(added) => { setAccepted(added); reloadRepositories(); }}
      onOpen={(id, number) => isLinkedTarget(linked, id, number) ? actions.applySelection({ ...linked, repository: id }) : actions.openFromStart(id, number)} />;
  }
  if (!repository && selection.repository) return <WorkspaceLoading repository={selection.repository} />;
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
        <NavigationToggle open={leftOpen} onToggle={actions.toggleLeft} />
        <aside className="panel left-panel" id="left-pane" aria-label="Repository navigation">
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
                    selectedRecord={merge}
                    fileCount={inventory?.state === 'ready' && inventory.value.state === 'available' ? inventory.value.files.length : undefined}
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
          <RepositoryContext repository={repository} health={health?.state} />
        </aside>
        <main className={`center${dockOpen && showDock ? ' dock-open' : ''}`} data-dock-sized={dockSizedByReader || undefined} ref={center} style={{ '--dock-height': `${dockHeight}px` } as CSSProperties}>
          <MapBar repository={repository} merge={merge} reportClosed={dockClosed} onShowReport={actions.openDock} onReturn={selection.merge ? actions.backToRepository : undefined}
            onAsk={selection.merge && width < compactBreakpoint ? () => focusChat() : undefined}
            reopenChat={width >= compactBreakpoint && !rightOpen} />
          <LandedMap
            repository={repository}
            merge={merge}
            head={head}
            inventory={inventory}
            selectedPath={selectedPath}
            onSelectPath={selectPath}
            onClear={() => actions.selectPath(undefined)}
            impact={reportTab === 'impact' ? resolvedImpact : undefined}
            impactReport={reportTab === 'impact' && impact?.state === 'ready' && impact.value.state === 'available' ? impact.value : undefined}
            onOpenDiff={actions.openFile}
            onAskInChat={focusChat}
            onSelectEdge={(edge) => {
              if (!impactSelection) return;
              actions.setImpactSelection({ ...impactSelection, edge });
              actions.setReportTab('impact');
              requestAnimationFrame(() => document.querySelector<HTMLButtonElement>('.impact-evidence-detail .impact-path [aria-pressed="true"]')?.focus());
            }}
          />
          {showDock && (
          <section key={`${repository?.id}:${selection.merge}`} className={`panel report dock${dockOpen ? ' is-open' : ''}`} aria-label="Report dock">
            <DockResizer height={dockHeight} container={center} onChange={(height) => { setDockSizedByReader(true); actions.setDockHeight(height, center.current?.clientHeight ?? 0); }} />
            <DockToggle open={dockOpen} controls={`report-${reportTab}-panel`} onToggle={actions.toggleDock} />
            <DockClose onClose={actions.closeDock} />
            <div className="dock-tabs">
              <Tabs
                label="Report"
                idPrefix="report"
                active={reportTab}
                onChange={(id) => actions.setReportTab(id as ReportTab)}
                tabs={[
                  {
                    id: 'overview',
                    label: 'Overview',
                    content: mergeNotice ?? (
                      <OverviewPanel
                        overview={repository && merge ? overview : undefined}
                        summary={summary} summaryPaused={viewPaused}
                        repository={repository}
                        title={merge?.title} basis={merge?.basis}
                        onOpenDiff={() => actions.setReportTab('diff')}
                        onSelectPath={actions.openFile}
                      />
                    ),
                  },
                  {
                    id: 'impact',
                    label: 'Impact',
                    content: mergeNotice ?? (
                      <ImpactPanel
                        basis={merge?.basis}
                        changedFiles={inventory?.state === 'ready' && inventory.value.state === 'available' ? inventory.value.files : undefined}
                        onOpenChangedFiles={() => { actions.setReportTab('diff'); document.getElementById('report-diff-tab')?.focus(); }}
                        repository={repository!}
                        impact={repository && merge ? impact : undefined}
                        selection={impactSelection}
                        resolved={resolvedImpact}
                        onSelect={actions.setImpactSelection}
                        onExpand={(endpoint) => actions.setImpactExpansion({ endpoint, depth: 5 })}
                        onFocus={actions.focusOnMap}
                        onOpenDiff={actions.openFile}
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
            {dockOpen && viewPaused && !mergeNotice && <div className="merge-notice" role="status">
              Report updates paused. <button type="button" onClick={retryView}>Retry loading</button>
            </div>}
          </section>
          )}
        </main>
        <aside className="panel chat" id="right-pane" aria-labelledby="chat-heading">
          <div className="chat-pane-heading">
            <h2 id="chat-heading">Chat</h2>
            {width >= compactBreakpoint && rightOpen && <ChatDisclosure open />}
          </div>
          <ChatPanel
            key={`${repository?.id}:${selection.merge}`}
            ref={chat}
            repository={repository}
            merge={selection.merge}
            mergeNotice={status
              ? status.kind === 'opening' || status.kind === 'preparing'
                ? `Waiting for PR #${status.number} before sending.`
                : `PR #${status.number} is unavailable. Open the report for details or choose Repository.`
              : undefined}
            path={selectedPath}
            hasDiff={(path) => inventory?.state === 'ready' && inventory.value.state !== 'unavailable' && inventory.value.files.some((file) => file.path === path)}
            onOpenCitation={(citation) => {
              const focus = citationImpact(citation);
              if (focus) actions.setImpactSelection(focus);
              actions.openFile(citation.path);
            }}
          />
        </aside>
      </div>
      <PaneSelector active={compactPane} onChange={actions.setCompactPane} />
    </div>
  );
}

mountWorkspace(Workspace);
