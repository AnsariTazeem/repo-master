import { Component, lazy, Suspense, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { ChevronDown, Filter, Info, X } from 'lucide-react';
import type { ChangedPath } from '../../server/git/landed-changes.ts';
import { readFilePatch, type ImpactReport, type MergeRecord, type RepositorySummary } from '../api.ts';
import { useLoad } from '../hooks.ts';
import {
  buildGraph3d,
  fileId,
  filterNodeIds,
  highlightedIds,
  highlightKey,
  languageOf,
  otherColor,
  otherName,
  patchLineCounts,
  presentStatuses,
  statusColor,
  statusNames,
  statusOrder,
  visibleEdges,
  type NodeStatus,
  type StatusFilter,
} from '../graph-3d.ts';
import { useWorkspace } from '../store.ts';
import { prefersReducedMotion, webglAvailable } from '../webgl.ts';
import { Skeleton } from './states.tsx';
import type { MapMode } from './map-3d-canvas.tsx';
import { BackToRepository } from './navigation.tsx';

const Map3dCanvas = lazy(() => import('./map-3d-canvas.tsx'));

/** Falls back to the 2D map when the 3D scene cannot start. */
class SceneBoundary extends Component<{ onFail: () => void; children: ReactNode }, { failed: boolean }> {
  state = { failed: false };
  static getDerivedStateFromError() {
    return { failed: true };
  }
  componentDidCatch() {
    this.props.onFail();
  }
  render() {
    return this.state.failed ? null : this.props.children;
  }
}

/** Dependent files and edges from an impact report, for the graph. */
export function impactGraphInput(report: ImpactReport | undefined) {
  const impacted = new Set<string>();
  const impactEdges: { from: string; to: string }[] = [];
  for (const finding of report?.findings ?? []) {
    for (const dependent of finding.dependents) {
      impacted.add(dependent.node.path);
      impactEdges.push({ from: finding.changed.path, to: dependent.node.path });
    }
  }
  return { impacted: [...impacted], impactEdges };
}

const statusLabel = (status: NodeStatus) => (status === 'other' ? otherName : statusNames[status]);
const dateFormat = new Intl.DateTimeFormat(undefined, { year: 'numeric', month: 'short', day: 'numeric' });

export function Map3dView({
  repository,
  merge,
  revision,
  files,
  repositoryFiles,
  impact,
  selectedPath,
  onSelectPath,
  onOpenDiff,
  onAskInChat,
  onClear,
  fallback,
}: {
  repository: RepositorySummary;
  /** Selected merged PR; the same map highlights its landed files. */
  merge?: MergeRecord;
  /** Default branch head the repository files come from. */
  revision: string;
  /** Landed files of the selected PR. */
  files: readonly ChangedPath[];
  repositoryFiles: readonly string[];
  /** Impact report, present while the Impact tab is active. */
  impact?: ImpactReport;
  selectedPath?: string;
  /** Called for a file of the selected PR that is clicked on the map. */
  onSelectPath: (path: string) => void;
  onOpenDiff: (path: string) => void;
  onAskInChat: (path: string) => void;
  onClear: () => void;
  fallback: ReactNode;
}) {
  const [mode, setMode] = useState<MapMode>('3d');
  const [failed, setFailed] = useState(false);
  const [ready, setReady] = useState(false);
  const [hiddenStatuses, setHiddenStatuses] = useState<ReadonlySet<NodeStatus>>(new Set());
  const [hiddenLanguages, setHiddenLanguages] = useState<ReadonlySet<string>>(new Set());
  const [hiddenFolders, setHiddenFolders] = useState<ReadonlySet<string>>(new Set());
  const [showLabels, setShowLabels] = useState(true);
  const [showEdges, setShowEdges] = useState(true);
  const [showClusters, setShowClusters] = useState(true);
  const [filterOpen, setFilterOpen] = useState(false);
  const [legendOpen, setLegendOpen] = useState(false);
  const [compactPanel, setCompactPanel] = useState<'context' | 'layers'>();
  const contextTrigger = useRef<HTMLButtonElement>(null);
  const layersTrigger = useRef<HTMLButtonElement>(null);
  const filterTrigger = useRef<HTMLButtonElement>(null);
  const [picked, setPicked] = useState<{ path?: string; base?: string }>();
  const supported = webglAvailable() && !failed;
  const mapFocus = useWorkspace((state) => state.mapFocus);
  const citedPath = useWorkspace((state) => state.citedPath);
  // A file chosen from the Impact report is focused on the map without opening its Diff.
  useEffect(() => {
    if (mapFocus) setPicked({ path: mapFocus.path, base: selectedPath });
  }, [mapFocus]); // eslint-disable-line react-hooks/exhaustive-deps

  // A node picked on the map belongs to the view it was picked in, so choosing or leaving a PR drops it.
  useEffect(() => setPicked(undefined), [merge?.number]);

  useEffect(() => {
    if (!filterOpen && !legendOpen && !compactPanel) return;
    const close = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      // Closing the popover uses the key, so the selected merge stays.
      event.preventDefault();
      if (compactPanel === 'context') contextTrigger.current?.focus();
      else if (compactPanel === 'layers') layersTrigger.current?.focus();
      else if (filterOpen) filterTrigger.current?.focus();
      setCompactPanel(undefined);
      setFilterOpen(false);
      setLegendOpen(false);
    };
    document.addEventListener('keydown', close);
    return () => document.removeEventListener('keydown', close);
  }, [filterOpen, legendOpen, compactPanel]);

  const togglePanel = (panel: 'context' | 'layers') => {
    setCompactPanel(current => current === panel ? undefined : panel);
    setFilterOpen(false);
    setLegendOpen(false);
  };

  const extra = useMemo(() => impactGraphInput(impact), [impact]);
  const graph = useMemo(() => buildGraph3d({ files, repositoryFiles, ...extra }), [files, repositoryFiles, extra]);
  const hidden = useMemo(
    () => ({ statuses: hiddenStatuses, languages: hiddenLanguages, folders: hiddenFolders }),
    [hiddenStatuses, hiddenLanguages, hiddenFolders],
  );
  const visible = useMemo(() => filterNodeIds(graph, hidden), [graph, hidden]);
  const edges = useMemo(() => visibleEdges(graph, visible, { impact: !!impact }), [graph, visible, impact]);
  const highlighted = useMemo(() => highlightedIds(graph), [graph]);
  const fileNodes = useMemo(() => graph.nodes.filter((node) => node.kind === 'file'), [graph]);
  const hiddenCount = fileNodes.filter((node) => !visible.has(node.id)).length;
  const languages = useMemo(() => [...new Set(fileNodes.map((node) => languageOf(node.path)))].sort(), [fileNodes]);

  const activePath = picked && picked.base === selectedPath ? picked.path : selectedPath;
  const selected = activePath ? graph.nodes.find((node) => node.id === fileId(activePath)) : undefined;
  const landed = selected ? files.find((file) => file.path === selected.path) : undefined;
  const patch = useLoad(
    merge && landed && supported ? (signal) => readFilePatch(repository, merge.number, landed.path, signal) : undefined,
    `map3d-patch:${repository.id}:${merge?.number}:${landed?.path}`,
  );
  const counts = patch?.state === 'ready' && patch.value.state === 'available' ? patchLineCounts(patch.value.hunks) : undefined;
  const lines = useMemo(
    () => new Map(selected && counts ? [[selected.path, counts.added + counts.removed]] : []),
    [selected, counts?.added, counts?.removed],
  );

  if (!supported) return <div className="map3d-list">{fallback}</div>;

  const flip = <T,>(set: ReadonlySet<T>, value: T) => {
    const next = new Set(set);
    if (!next.delete(value)) next.add(value);
    return next;
  };
  const present = presentStatuses(graph);
  const impactedFiles = graph.nodes.filter((node) => node.status === 'impacted').length;
  const flags = [
    { label: 'Labels', on: showLabels, set: setShowLabels },
    { label: 'Edges', on: showEdges, set: setShowEdges },
    { label: 'Clusters', on: showClusters, set: setShowClusters },
  ];
  const reset = () => {
    setHiddenStatuses(new Set());
    setHiddenLanguages(new Set());
    setHiddenFolders(new Set());
  };
  const choose = (path: string) => {
    setPicked({ path, base: selectedPath });
    if (files.some((file) => file.path === path)) onSelectPath(path);
  };

  return (
    <div
      className="map3d"
      data-ready={ready}
      data-mode={mode}
      data-nodes={graph.nodes.length}
      data-visible-nodes={visible.size}
      data-edges={showEdges ? edges.length : 0}
      data-focus={activePath ?? ''}
      data-highlight={highlighted.size > 0}
    >
      <div className="map3d-stage">
        <SceneBoundary onFail={() => setFailed(true)}>
          <Suspense fallback={<Skeleton label="Loading the 3D map…" rows={5} />}>
            <Map3dCanvas
              graph={graph}
              visible={visible}
              edges={edges}
              highlighted={highlighted}
              frameKey={highlightKey(merge?.number, highlighted)}
              selectedId={selected?.id}
              citedId={citedPath ? fileId(citedPath) : undefined}
              lines={lines}
              showLabels={showLabels}
              showEdges={showEdges}
              showClusters={showClusters}
              mode={mode}
              reducedMotion={prefersReducedMotion()}
              onSelect={choose}
              onReady={() => setReady(true)}
            />
          </Suspense>
        </SceneBoundary>
      </div>

      <div className="map3d-top" data-compact-panel={filterOpen ? 'filter' : compactPanel}>
        {merge ? (
          <>
            <button ref={contextTrigger} className="map3d-compact-context" type="button" aria-label={`Details for PR #${merge.number}`}
              aria-controls="map3d-pr-summary" aria-expanded={compactPanel === 'context'} onClick={() => togglePanel('context')}>
              <span>#{merge.number}</span> <ChevronDown size={12} aria-hidden="true" />
            </button>
            <div id="map3d-pr-summary" className="map3d-banner" role="status" aria-label="Pull request summary">
              <span className="map3d-banner-title">
                <strong>#{merge.number}</strong> {merge.title}
              </span>
              <BackToRepository className="map3d-back" />
              <span className="map3d-banner-meta">
                {[merge.author, merge.mergedAt && dateFormat.format(new Date(merge.mergedAt))].filter(Boolean).join(' · ')}
              </span>
              {impact && (
                <span className="map3d-banner-meta">
                  <strong>{impact.summary.symbols}</strong> changed {impact.summary.symbols === 1 ? 'symbol' : 'symbols'} ·{' '}
                  <strong>{impactedFiles}</strong> impacted {impactedFiles === 1 ? 'file' : 'files'}
                </span>
              )}
            </div>
          </>
        ) : (
          <span />
        )}
        <div className="map3d-controls" role="group" aria-label="Map display">
          <button ref={layersTrigger} type="button" className="map3d-compact-layers" aria-controls="map3d-layer-options"
            aria-expanded={compactPanel === 'layers'} onClick={() => togglePanel('layers')}>Layers <ChevronDown size={12} aria-hidden="true" /></button>
          <div className="map3d-layer-options" id="map3d-layer-options" role="group" aria-label="Map layers">
            {flags.map(({ label, on, set }) => (
              <button key={label} type="button" title={`${on ? 'Hide' : 'Show'} ${label.toLowerCase()}`} aria-pressed={on} onClick={() => set(!on)}>{label}</button>
            ))}
          </div>
          <button ref={filterTrigger} type="button" title="Filter by status, language or folder" aria-expanded={filterOpen} aria-controls="map3d-filter"
            onClick={() => { setCompactPanel(undefined); setFilterOpen(!filterOpen); }}>
            <Filter size={14} aria-hidden="true" /> Filter{hiddenCount > 0 && <span className="map3d-count">{hiddenCount} hidden</span>}
          </button>
          <div className="map3d-dimension" role="group" aria-label="Map dimension">
            {(['2d', '3d'] as const).map((value) => (
              <button key={value} type="button" title={`View the map in ${value.toUpperCase()}`} aria-pressed={mode === value} onClick={() => setMode(value)}>
                {value === '2d' ? '2D' : '3D'}
              </button>
            ))}
          </div>
          {filterOpen && (
            <div className="map3d-filter" id="map3d-filter" role="group" aria-label="Filter the map">
              <fieldset>
                <legend>Change type</legend>
                {statusOrder.map((status) => (
                  <button key={status} type="button" aria-pressed={!hiddenStatuses.has(status)} onClick={() => setHiddenStatuses(flip(hiddenStatuses, status))}>
                    <span className="map3d-swatch" style={{ background: statusColor(status) }} aria-hidden="true" />
                    {statusNames[status]}
                  </button>
                ))}
                <button type="button" aria-pressed={!hiddenStatuses.has('other')} onClick={() => setHiddenStatuses(flip(hiddenStatuses, 'other'))}>
                  <span className="map3d-swatch" style={{ background: otherColor }} aria-hidden="true" />
                  {otherName}
                </button>
              </fieldset>
              <fieldset>
                <legend>Language</legend>
                {languages.map((language) => (
                  <button key={language} type="button" aria-pressed={!hiddenLanguages.has(language)} onClick={() => setHiddenLanguages(flip(hiddenLanguages, language))}>
                    {language || 'no extension'}
                  </button>
                ))}
              </fieldset>
              <fieldset>
                <legend>Folder</legend>
                {graph.clusters.map((cluster) => (
                  <button key={cluster.name} className="map3d-folder-choice" type="button" aria-pressed={!hiddenFolders.has(cluster.name)} onClick={() => setHiddenFolders(flip(hiddenFolders, cluster.name))}>
                    {cluster.label}
                  </button>
                ))}
              </fieldset>
              <div className="map3d-filter-foot">
                <span role="status">{hiddenCount} hidden</span>
                <button type="button" onClick={reset} disabled={hiddenCount === 0 && !hiddenLanguages.size && !hiddenFolders.size && !hiddenStatuses.size}>
                  Reset
                </button>
              </div>
            </div>
          )}
        </div>
      </div>

      {selected && (
        <div className="map3d-card" role="region" aria-label="Selected file" key={selected.id}>
          <div className="map3d-card-head">
            <code className="map3d-card-path">{selected.path}</code>
            <button
              type="button"
              className="map3d-close"
              aria-label="Close file details"
              onClick={() => {
                setPicked({ path: undefined, base: selectedPath });
                onClear();
              }}
            >
              <X size={14} aria-hidden="true" />
            </button>
          </div>
          <div className="map3d-card-meta">
            <span className={`map3d-badge map3d-badge-${selected.status}`}>{statusLabel(selected.status)}</span>
            {counts && (
              <span>
                <span className="map3d-added">+{counts.added}</span> <span className="map3d-removed">−{counts.removed}</span>
              </span>
            )}
            <span className="map3d-muted" title={merge?.landed ?? revision}>
              {merge?.basis === 'submitted-patch' ? 'Submitted head' : merge ? 'Landed revision' : 'Branch head'}
            </span>
          </div>
          <div className="map3d-card-actions">
            {landed && (
              <button type="button" onClick={() => onOpenDiff(selected.path)}>
                Open diff
              </button>
            )}
            <button type="button" onClick={() => onAskInChat(selected.path)}>
              Ask in chat
            </button>
          </div>
        </div>
      )}

      <div className="map3d-legend" data-open={legendOpen}>
        <button
          type="button"
          className="map3d-legend-toggle"
          aria-expanded={legendOpen}
          aria-controls="map3d-legend-card"
          aria-label="Colour legend"
          onClick={() => setLegendOpen(!legendOpen)}
        >
          <Info size={14} aria-hidden="true" />
        </button>
        <ul className="map3d-legend-card" id="map3d-legend-card" aria-label="Colours">
          {present.map((status) => (
            <li key={status}>
              <span className="map3d-swatch" style={{ background: statusColor(status) }} aria-hidden="true" />
              {statusLabel(status)}
            </li>
          ))}
        </ul>
      </div>
    </div>
  );
}
