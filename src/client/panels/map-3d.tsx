import { Component, lazy, Suspense, useEffect, useMemo, useRef, useState, type ReactNode, type CSSProperties } from 'react';
import { Folder, ChevronDown, Filter, Info, Layers3, X } from 'lucide-react';
import type { ChangedPath } from '../../server/git/landed-changes.ts';
import { readFilePatch, type ImpactReport, type MergeInventory, type MergeRecord, type RepositorySummary } from '../api.ts';
import { useLoad } from '../hooks.ts';
import {
  workspaceGraphLayouts,
  fileId,
  directoryId,
  filterNodeIds,
  highlightedIds,
  highlightKey,
  languageOf,
  otherName,
  patchLineCounts,
  presentStatuses,
  statusNames,
  statusOrder,
  visibleEdges,
  type NodeStatus,
} from '../graph-3d.ts';
import { useWorkspace, workspaceStore } from '../store.ts';
import { mapLayoutPreference, type MapLayout } from '../map-layouts.ts';
import { MapFileInspector } from './map-file-inspector.tsx';
import { spatialInk } from '../map-spatial-material.ts';
import './map-file-inspector.css';
import { MapNavigator } from './map-navigator.tsx';
import { mapFileSource, recordedMapLineCounts } from '../map-source.ts';
import { withinFolder } from '../map-navigator.ts';

import { prefersReducedMotion, webglAvailable } from '../webgl.ts';
import { Skeleton } from './states.tsx';
import type { MapMode } from './map-3d-canvas.tsx';
import { impactGraphInput } from '../map-evidence.ts';
import type { RepositoryFileSample } from '../repository-graph.ts';
import { MapCoverageNote } from './map-coverage.tsx';
import { coverageNotes } from '../map-coverage.ts';

export interface MapVisit {
  mode?: MapMode;
  layout?: MapLayout;
  folder?: string;
  path?: string;
}

// Read the layout preference before canonical repository navigation strips the query string.
const layoutPreference = (() => {
  if (typeof window === 'undefined') return mapLayoutPreference('');
  try { return mapLayoutPreference(window.location.search, window.sessionStorage); }
  catch { return mapLayoutPreference(window.location.search); }
})();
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

const statusLabel = (status: NodeStatus) => (status === 'other' ? otherName : statusNames[status]);

export function Map3dView({
  repository,
  visit,
  merge,
  revision,
  files,
  inventory,
  repositoryFiles,
  sample,
  impact,
  selectedPath,
  onSelectPath,
  onOpenDiff,
  onAskInChat,
  onClear,
  fallback,
}: {
  repository: RepositorySummary;
  visit: MapVisit;
  /** Selected merged PR; the same map highlights its landed files. */
  merge?: MergeRecord;
  /** Recorded revision the repository files come from. */
  revision: string;
  /** Landed files of the selected PR. */
  files: readonly ChangedPath[];
  inventory?: MergeInventory;
  repositoryFiles: readonly string[];
  sample: RepositoryFileSample;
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
  const [mode, setMode] = useState<MapMode>(visit.mode ?? '3d');
  const [layout, setLayout] = useState<MapLayout>(visit.layout ?? layoutPreference.get());
  const theme = useWorkspace(state => state.theme);
  const [folder, setFolder] = useState(visit.folder ?? '');
  const [exploreOpen, setExploreOpen] = useState(false);
  const [resetFrame, setResetFrame] = useState(0);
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
  const [compactPanel, setCompactPanel] = useState<'layers'>();
  const guideTrigger = useRef<HTMLButtonElement>(null);
  const layersTrigger = useRef<HTMLButtonElement>(null);
  const filterTrigger = useRef<HTMLButtonElement>(null);
  const [inspectorPath, setInspectorPath] = useState<string>();
  const [picked, setPicked] = useState<{ path?: string; base?: string } | undefined>(visit.path ? { path: visit.path, base: selectedPath } : undefined);
  const supported = webglAvailable() && !failed;
  const mapFocus = useWorkspace((state) => state.mapFocus);
  const citedPath = useWorkspace((state) => state.citedPath);
  // A file chosen from the Impact report is focused on the map without opening its Diff.
  useEffect(() => {
    if (mapFocus) setPicked({ path: mapFocus.path, base: selectedPath });
  }, [mapFocus]); // eslint-disable-line react-hooks/exhaustive-deps

  // A node picked on the map belongs to the view it was picked in, so choosing or leaving a PR drops it.
  // The parent keys this view to the repository and PR. Returning from a proof restores the local visit.

  useEffect(() => {
    if (!filterOpen && !legendOpen && !compactPanel) return;
    const close = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      // Closing the popover uses the key, so the selected merge stays.
      event.preventDefault();
      if (legendOpen) guideTrigger.current?.focus();
      else if (compactPanel === 'layers') layersTrigger.current?.focus();
      else if (filterOpen) filterTrigger.current?.focus();
      setCompactPanel(undefined);
      setFilterOpen(false);
      setLegendOpen(false);
    };
    document.addEventListener('keydown', close);
    return () => document.removeEventListener('keydown', close);
  }, [filterOpen, legendOpen, compactPanel]);

  const togglePanel = (panel: 'layers') => {
    setExploreOpen(false);
    setCompactPanel(current => current === panel ? undefined : panel);
    setFilterOpen(false);
    setLegendOpen(false);
  };

  const activePath = picked && picked.base === selectedPath ? picked.path : selectedPath;
  const extra = useMemo(() => impactGraphInput(impact, files), [impact, files]);
  // Camera, theme, hover and tab changes don't invalidate a visited layout.
  const layoutFor = useMemo(() => workspaceGraphLayouts({ files, repositoryFiles, ...extra }), [files, repositoryFiles, extra]);
  const graph = useMemo(() => layoutFor(layout), [layoutFor, layout]);
  const hidden = useMemo(
    () => ({ statuses: hiddenStatuses, languages: hiddenLanguages, folders: hiddenFolders }),
    [hiddenStatuses, hiddenLanguages, hiddenFolders],
  );
  const available = useMemo(() => filterNodeIds(graph, hidden), [graph, hidden]);
  const visible = useMemo(() => folder ? new Set(graph.nodes.filter(n => available.has(n.id) && withinFolder(n.path, folder)).map(n => n.id)) : available, [graph, available, folder]);
  const edges = useMemo(() => visibleEdges(graph, visible, { impact: !!impact }), [graph, visible, impact]);
  const highlighted = useMemo(() => highlightedIds(graph), [graph]);
  const fileNodes = useMemo(() => graph.nodes.filter((node) => node.kind === 'file'), [graph]);
  const hiddenCount = fileNodes.filter((node) => !available.has(node.id)).length;
  const visibleFiles = fileNodes.filter(node => visible.has(node.id)).length;
  const languages = useMemo(() => [...new Set(fileNodes.map((node) => languageOf(node.path)))].sort(), [fileNodes]);
  const selected = activePath && visible.has(fileId(activePath)) ? graph.nodes.find((node) => node.id === fileId(activePath)) : undefined;
  // Choose one of the report's actual evidenced paths, not a presumed link between its endpoint files.
  const proofFindings = extra.findings;
  const evidence = useMemo(() => {
    if (!selected) return undefined;
    let best: { endpoint: string; dependent: string; hops: number } | undefined;
    for (const finding of proofFindings) for (const dependent of finding.dependents) {
      if ((finding.changed.path === selected.path || dependent.node.path === selected.path) && (!best || dependent.hops < best.hops))
        best = { endpoint: finding.changed.id, dependent: dependent.node.id, hops: dependent.hops };
    }
    return best;
  }, [proofFindings, selected]);
  const landed = selected ? files.find((file) => file.path === selected.path) : undefined;
  const source = selected ? mapFileSource(revision, selected.status, merge, landed?.status) : undefined;
  const recordedCounts = recordedMapLineCounts(inventory, repository.id, merge, landed);
  const readPatch = merge && landed && supported && !recordedCounts
    ? (signal: AbortSignal) => readFilePatch(repository, merge.number, landed.path, signal)
    : undefined;
  const patch = useLoad(readPatch,
    JSON.stringify(['map3d-patch', repository.id, repository.accessScope, merge?.number, merge?.before, merge?.landed, landed?.path, !!readPatch]),
  );
  const counts = recordedCounts ?? (patch?.state === 'ready' && patch.value.state === 'available' ? patchLineCounts(patch.value.hunks) : undefined);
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
  const swatch = (status: NodeStatus) => spatialInk[theme][status];
  const impactedFiles = graph.coverage.dependents.total;
  const hasMapLimits = coverageNotes(sample, graph.coverage).length > 0;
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
  const enterFolder = (value: string) => {
    visit.folder = value; visit.path = undefined; setFolder(value);
    setPicked({ path: undefined, base: selectedPath }); setResetFrame(v => v + 1);
  };
  const choose = (path: string) => {
    if (visible.has(directoryId(path))) return enterFolder(path);
    visit.path = path;
    setInspectorPath(path);
    setPicked({ path, base: selectedPath });
    if (files.some((file) => file.path === path)) onSelectPath(path);
  };

  return (
    <div
      className="map3d"
      style={{
        '--spatial-label': spatialInk[theme].label, '--spatial-ink': spatialInk[theme].selected,
        '--spatial-bg': spatialInk[theme].background,
      } as CSSProperties}
      data-ready={ready}
      data-mode={mode}
      data-layout={layout}
      data-visible-files={visibleFiles}
      data-full-nodes={graph.nodes.length}
      data-folder={folder}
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
              theme={theme}
              prioritizeChanges={!!merge}
              visible={visible}
              edges={edges}
              highlighted={highlighted}
              frameKey={highlightKey(merge?.number, highlighted)}
              scopedFolder={folder || undefined}
              focusFrameKey={folder}
              resetFrameToken={resetFrame}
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
        <div className="map3d-controls" role="group" aria-label="Map display">
          <MapNavigator nodes={graph.nodes} available={available} folder={folder} open={exploreOpen} onOpen={setExploreOpen}
            closePeers={() => { setCompactPanel(undefined); setFilterOpen(false); setLegendOpen(false); }}
            layout={layout} onLayout={value => { layoutPreference.select(value); visit.layout = value; setLayout(value); }}
            onFolder={enterFolder}
            onFile={path => { visit.path = path; setInspectorPath(path); setPicked({ path, base: selectedPath }); }}
            onReframe={() => { visit.path = undefined; setPicked({ path: undefined, base: selectedPath }); setResetFrame(v => v + 1); }} />
          <button ref={layersTrigger} type="button" className="map3d-compact-layers" title="Choose map layers" aria-controls="map3d-layer-options"
            aria-expanded={compactPanel === 'layers'} onClick={() => togglePanel('layers')}><Layers3 className="map-layout-icon" size={17} aria-hidden="true" /><span className="map-layout-compact-word">Layers</span> <ChevronDown size={12} aria-hidden="true" /></button>
          <div className="map3d-layer-options" id="map3d-layer-options" role="group" aria-label="Map layers">
            {flags.map(({ label, on, set }) => (
              <button key={label} type="button" title={`${on ? 'Hide' : 'Show'} ${label.toLowerCase()}`} aria-pressed={on} onClick={() => set(!on)}>{label}</button>
            ))}
          </div>
          <button ref={filterTrigger} type="button" title="Filter by status, language or folder" aria-expanded={filterOpen} aria-controls="map3d-filter"
            onClick={() => { setExploreOpen(false); setCompactPanel(undefined); setFilterOpen(!filterOpen); }}>
            <Filter size={14} aria-hidden="true" /> <span className="map-layout-compact-word">Filter</span>{hiddenCount > 0 && <span className="map3d-count">{hiddenCount} hidden</span>}
          </button>
          <div className="map3d-dimension" role="group" aria-label="Map dimension">
            {(['2d', '3d'] as const).map((value) => (
              <button key={value} type="button" title={`View the map in ${value.toUpperCase()}`} aria-pressed={mode === value} onClick={() => { visit.mode = value; setMode(value); }}>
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
                    <span className="map3d-swatch" style={{ background: swatch(status) }} aria-hidden="true" />
                    {statusNames[status]}
                  </button>
                ))}
                <button type="button" aria-pressed={!hiddenStatuses.has('other')} onClick={() => setHiddenStatuses(flip(hiddenStatuses, 'other'))}>
                  <span className="map3d-swatch" style={{ background: swatch('other') }} aria-hidden="true" />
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

      {folder && !selected && <div className="map3d-scope"><button type="button" aria-label={'Leave folder ' + folder + ' and show the whole map'}
          onClick={() => { visit.folder = ''; setFolder(''); setResetFrame(v => v + 1); }}>
        <Folder size={12} aria-hidden="true" /><span>{folder}/</span><X size={12} aria-hidden="true" /></button></div>}
      {selected && (
        <MapFileInspector open={inspectorPath === selected.path} path={selected.path} onOpen={()=>setInspectorPath(selected.path)}
          onDismiss={()=>{ setInspectorPath(undefined); setPicked({path:undefined,base:selectedPath}); visit.path=undefined; onClear();
            requestAnimationFrame(()=>document.querySelector<HTMLButtonElement>('.map-nav-trigger')?.focus()); }}>
        <div className="map3d-card" role="region" aria-label="Selected file" key={selected.id}>
          <div className="map3d-card-head">
            <code className="map3d-card-path">{selected.path}</code>
            <button
              type="button"
              className="map3d-close"
              aria-label="Close file details"
              onClick={() => {
                setInspectorPath(undefined);
                setPicked({ path: undefined, base: selectedPath });
                visit.path = undefined; onClear();
                requestAnimationFrame(()=>document.querySelector<HTMLButtonElement>('.map-nav-trigger')?.focus());
              }}
            >
              <X size={14} aria-hidden="true" />
            </button>
          </div>
          <div className="map3d-card-meta">
            <span className={`map3d-badge map3d-badge-${selected.status}`}>{statusLabel(selected.status)}</span>
            {counts && (
              <span title={recordedCounts ? 'Recorded line counts' : undefined}>
                <span className="map3d-added">+{counts.added}</span> <span className="map3d-removed">−{counts.removed}</span>
              </span>
            )}
            <span className="map3d-muted">{source?.label}</span>
          </div>
          <div className="map3d-card-actions">
            {source?.revision && <a className="map3d-source" href={'https://github.com/' + [repository.owner, repository.name, 'blob', source.revision, ...selected.path.split('/')].map(encodeURIComponent).join('/')} target="_blank" rel="noreferrer">Open source</a>}
            {evidence && <button type="button" onClick={() => {
              visit.path = selected.path;
              const actions = workspaceStore().getState();
              actions.setReportTab('impact');
              actions.setImpactSelection({ endpoint: evidence.endpoint, dependent: evidence.dependent, edge: 0 });
              requestAnimationFrame(() => document.querySelector<HTMLButtonElement>('.impact-evidence-detail .impact-path [aria-pressed="true"]')?.focus());
            }}>Trace a source path</button>}
            {landed && (
              <button type="button" onClick={() => { setInspectorPath(undefined); onOpenDiff(selected.path); }}>
                Open diff
              </button>
            )}
            <button type="button" onClick={() => { setInspectorPath(undefined); onAskInChat(selected.path); }}>
              Ask in chat
            </button>
          </div>
        </div>
        </MapFileInspector>
      )}

      <div className="map3d-legend" data-open={legendOpen}>
        <button
          type="button"
          ref={guideTrigger}
          className="map3d-legend-toggle"
          aria-expanded={legendOpen}
          aria-controls="map3d-guide"
          aria-label={hasMapLimits ? 'Map guide: coverage and colours' : 'Map guide: colours and coverage'}
          title={hasMapLimits ? 'Some map data is not shown. View the limits and colour key.' : 'View map coverage and colour key'}
          onClick={() => { setFilterOpen(false); setCompactPanel(undefined); setExploreOpen(false); setLegendOpen(!legendOpen); }}
        >
          <Info size={14} aria-hidden="true" /><span>{hasMapLimits ? 'Map coverage' : 'Map guide'}</span>
        </button>
        {legendOpen && <div className="map3d-guide" id="map3d-guide" role="region" aria-label="Map guide">
          <strong>Reading the map</strong>
          <p>Diamonds are folders; dots are files. File colours show changes first, then folder groups. Zoom in for more names.</p>
          <ul className="map3d-legend-card" id="map3d-legend-card" aria-label="Colours">
          {showEdges && edges.some(edge => edge.kind === 'parent') &&
            <li><span className="map-edge-key map-edge-key-folder" style={{ borderColor: spatialInk[theme].parent }} aria-hidden="true" />Folder contains file or folder</li>}
          {showEdges && edges.some(edge => edge.kind === 'impact') &&
            <li><span className="map-edge-key map-edge-key-reference" style={{ borderColor: spatialInk[theme].impact }} aria-hidden="true" />Reference in source</li>}
          {present.map((status) => (
            <li key={status}>
              <span className="map3d-swatch" style={{ background: swatch(status) }} aria-hidden="true" />
              {statusLabel(status)}
            </li>
          ))}
          </ul>
          {impact && <p><strong>{impact.summary.symbols}</strong> changed {impact.summary.symbols === 1 ? 'symbol' : 'symbols'} · {impactedFiles ? <><strong>{impactedFiles}</strong> other {impactedFiles === 1 ? 'file' : 'files'} may be affected</> : 'No other files linked by available evidence'}</p>}
          <MapCoverageNote sample={sample} coverage={graph.coverage} />
        </div>}
      </div>
    </div>
  );
}
