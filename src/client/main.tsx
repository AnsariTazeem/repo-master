import { ArrowLeft, Map as MapIcon } from 'lucide-react';
import { useRef, useState } from 'react';
import {
  requestOlderMerges,
  listRepositories,
  readHeadRevision,
  readImpact,
  type RepositorySummary,
} from './api.ts';
import { fileSelectionScope, resolveSelectedPath } from './file-graph.ts';
import { resolveImpactSelection } from './impact-graph.ts';
import { useLoad, usePolled } from './hooks.ts';
import { useSelectedMerge } from './use-selected-merge.ts';
import { readSelection } from './selection-url.ts';
import { syncAddress } from './address-sync.ts';
import { useWorkspace, workspaceStore, type LeftTab, type ReportTab } from './store.ts';
import { isPending } from './format.ts';
import { isIndexingState } from './indexing.ts';
import { createRoot } from 'react-dom/client';
import { checkHealth } from './panels/repository.tsx';
import { MapBar, PaneSelector, PaneToggle, WorkspaceHeader, usePaneShortcuts, useThemeEffect, useViewportWidth } from './panels/shell.tsx';
import { visiblePane } from './workspace-layout.ts';
import { DiffInventory, FileHunks } from './panels/diff.tsx';
import { Explorer } from './panels/navigation.tsx';
import { MergedPrs } from './panels/merged-prs.tsx';
import { ImpactPanel } from './panels/impact.tsx';
import { LandedMap } from './panels/landed-map.tsx';
import { OverviewPanel } from './panels/overview.tsx';
import { citationImpact } from './chat-view.ts';
import { ChatPanel, type ChatHandle } from './panels/chat.tsx';
import { StartPage } from './panels/start.tsx';
import { Tabs } from './panels/tabs.tsx';
import { ImportLine } from './panels/import-line.tsx';
import { MergeSelectionNotice } from './panels/states.tsx';
import './style.css';

function Workspace() {
  const actions = workspaceStore().getState();
  const selection = useWorkspace((state) => state);
  const { leftTab, reportTab, reviewSurface, leftOpen, rightOpen, compactPane, theme, impactSelection, impactExpansion: expanded } = selection;
  useThemeEffect();
  usePaneShortcuts();
  const width = useViewportWidth();
  const mapToggle = useRef<HTMLButtonElement>(null);
  const returnFocus = useRef<HTMLElement | null>(null);
  const chat = useRef<ChatHandle>(null);
  const health = useLoad(checkHealth, 'health');
  const [pendingList, setPendingList] = useState(false);
  const [repositories, reloadRepositories] = usePolled(listRepositories, 'repositories', pendingList);
  const repositoryList = repositories?.state === 'ready' ? repositories.value : [];
  const anyPending = repositoryList.some((candidate) => isPending(candidate.status));
  if (anyPending !== pendingList) setPendingList(anyPending);
  // Use the accepted POST response while the visitor's repository list refreshes.
  const [accepted, setAccepted] = useState<RepositorySummary>();
  const repository = repositoryList.find((candidate) => candidate.id === selection.repository)
    ?? (accepted?.id === selection.repository ? accepted : undefined);
  const showStart = selection.adding || (!repository && (!selection.repository || (repositories?.state !== 'loading' && repositories !== undefined)));

  const { merge, status, retry, viewPaused, retryView, inventory, overview, impact: viewImpact, summary } =
    useSelectedMerge(repository, selection.merge, !!selection.report);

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

  const reviewing = !!selection.merge && reviewSurface === 'report';
  const exploreMap = (path?: string) => {
    returnFocus.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    if (path) actions.focusOnMap(path);
    else actions.setReviewSurface('map');
    requestAnimationFrame(() => mapToggle.current?.focus());
  };
  const backToReport = () => {
    actions.setReviewSurface('report');
    requestAnimationFrame(() => {
      const previous = returnFocus.current;
      if (previous?.isConnected && previous.offsetWidth) previous.focus();
      else document.getElementById(`report-${reportTab}-tab`)?.focus();
      returnFocus.current = null;
    });
  };
  const [headAttempt, setHeadAttempt] = useState(0);
  const head = useLoad(
    repository ? (signal) => readHeadRevision(repository, signal) : undefined,
    `head:${repository?.id}:${repository?.status}:${headAttempt}`,
  );
  const mergeNotice = status && <MergeSelectionNotice status={status} onRetry={retry} />;
  const report = mergeNotice ?? (merge && inventory
    ? <DiffInventory merge={merge} inventory={inventory} selectedPath={selectedPath} onSelectPath={selectPath} />
    : <p>Select a merged PR to see its landed files.</p>);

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
        <StartPage repositories={repositoryList} loaded={repositories?.state} onAdded={(added) => { setAccepted(added); reloadRepositories(); }} onOpen={actions.openFromStart} />
      </>
    );
  }
  return (
    <div className="workspace-enter">
      {header}
      <ImportLine repository={repository} onChooseAnother={actions.startAdding} />
      <div
        className="workspace"
        data-review={reviewing ? 'report' : 'map'}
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
        </aside>
        <main className="center">
          {selection.merge ? (
            <div className="review-header">
              <div className="review-identity">
                <div className="review-kicker">
                  {repository && <><button type="button" className="review-repo" aria-label={`Return to ${repository.id} repository`} onClick={actions.backToRepository}>{repository.id.split('/').pop()}</button><span aria-hidden="true"> / </span></>}
                  Merged PR #{selection.merge}
                </div>
                <h1>{merge?.title || 'Pull request report'}</h1>
              </div>
              <div className="review-actions">
                {reviewing && (width < 1100 || !rightOpen) && (
                  <button type="button" className="review-action" onClick={() => focusChat()}>Ask about this change</button>
                )}
                <button type="button" className="review-action" ref={mapToggle} onClick={() => reviewing ? exploreMap() : backToReport()}>
                  {reviewing ? <MapIcon size={15} aria-hidden="true" /> : <ArrowLeft size={15} aria-hidden="true" />}
                  {reviewing ? 'Explore map' : 'Back to report'}
                </button>
              </div>
            </div>
          ) : <MapBar repository={repository} />}
          {!reviewing && (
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
              actions.setReviewSurface('report');
              requestAnimationFrame(() => document.querySelector<HTMLButtonElement>('.impact-evidence-detail .impact-path [aria-pressed="true"]')?.focus());
            }}
          />
          )}
          {selection.merge && (
          <section key={`${repository?.id}:${selection.merge}`} className="panel report review-report" aria-label="Pull request report" hidden={!reviewing}>
            {viewPaused && !mergeNotice && (
              <div className="merge-notice" role="status">
                Report updates paused. <button type="button" onClick={retryView}>Retry loading</button>
              </div>
            )}
            <div className="report-tabs">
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
                        summary={summary}
                        summaryPaused={viewPaused}
                        repository={repository}
                        title={merge?.title}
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
                        onFocus={exploreMap}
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
          </section>
          )}
        </main>
        <aside className="panel chat" id="right-pane" aria-labelledby="chat-heading">
          <h2 id="chat-heading">
            Chat
            <PaneToggle side="right" open={rightOpen} controls="right-pane" onToggle={actions.toggleRight} />
          </h2>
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
      <PaneSelector reviewing={reviewing} active={compactPane} onChange={actions.setCompactPane} />
    </div>
  );
}

const root = document.getElementById('root');
if (!root) throw new Error('Workspace root is missing');
const store = workspaceStore(readSelection(window.location.search));
syncAddress(store);
createRoot(root).render(<Workspace />);
