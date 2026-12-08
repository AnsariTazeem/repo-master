import { Component, lazy, Suspense, useMemo, useState, type ReactNode } from 'react';
import { Box, List } from 'lucide-react';
import type { ChangedPath } from '../../server/git/landed-changes.ts';
import { readFilePatch, type ImpactReport, type MergeRecord, type RepositorySummary } from '../api.ts';
import { useLoad } from '../hooks.ts';
import {
  buildGraph3d,
  fileId,
  patchLineCounts,
  statusColors,
  statusNames,
  statusOrder,
  visibleEdges,
  visibleNodeIds,
  type NodeStatus,
  type StatusFilter,
} from '../graph-3d.ts';
import { prefersReducedMotion, webglAvailable } from '../webgl.ts';
import { Skeleton } from './states.tsx';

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

export function Map3dView({
  repository,
  merge,
  files,
  impact,
  selectedPath,
  onSelectPath,
  onOpenDiff,
  onAskInChat,
  fallback,
}: {
  repository: RepositorySummary;
  merge: MergeRecord;
  files: readonly ChangedPath[];
  /** Impact report, present while the Impact tab is active. */
  impact?: ImpactReport;
  selectedPath?: string;
  /** Called when a node is clicked. */
  onSelectPath: (path: string) => void;
  onOpenDiff: (path: string) => void;
  onAskInChat: (path: string) => void;
  fallback: ReactNode;
}) {
  const [listView, setListView] = useState(false);
  const [failed, setFailed] = useState(false);
  const [ready, setReady] = useState(false);
  const [hidden, setHidden] = useState<ReadonlySet<NodeStatus>>(new Set());
  const [showLabels, setShowLabels] = useState(true);
  const [showEdges, setShowEdges] = useState(true);
  const [showClusters, setShowClusters] = useState(true);
  const supported = webglAvailable() && !failed;

  const extra = useMemo(() => impactGraphInput(impact), [impact]);
  const graph = useMemo(() => buildGraph3d({ files, ...extra }), [files, extra]);
  const visible = useMemo(() => visibleNodeIds(graph, hidden), [graph, hidden]);
  const edges = useMemo(() => visibleEdges(graph, visible, { impact: !!impact }), [graph, visible, impact]);

  const selected = selectedPath ? graph.nodes.find((node) => node.id === fileId(selectedPath)) : undefined;
  const patch = useLoad(
    selected && supported && !listView ? (signal) => readFilePatch(repository, merge.number, selected.path, signal) : undefined,
    `map3d-patch:${repository.id}:${merge.number}:${selected?.path}`,
  );
  const counts = patch?.state === 'ready' && patch.value.state === 'available' ? patchLineCounts(patch.value.hunks) : undefined;
  const lines = useMemo(
    () => new Map(selected && counts ? [[selected.path, counts.added + counts.removed]] : []),
    [selected, counts?.added, counts?.removed],
  );

  if (!supported || listView) {
    return (
      <div className="map3d-list">
        {supported && (
          <button type="button" className="map3d-switch" onClick={() => setListView(false)}>
            <Box size={14} aria-hidden="true" /> 3D view
          </button>
        )}
        {fallback}
      </div>
    );
  }

  const toggle = (status: StatusFilter) =>
    setHidden((current) => {
      const next = new Set(current);
      if (!next.delete(status)) next.add(status);
      return next;
    });
  const present = new Set(graph.nodes.map((node) => node.status));
  const impactedFiles = graph.nodes.filter((node) => node.status === 'impacted').length;
  const flags = [
    { label: 'Labels', on: showLabels, set: setShowLabels },
    { label: 'Edges', on: showEdges, set: setShowEdges },
    { label: 'Clusters', on: showClusters, set: setShowClusters },
  ];

  return (
    <div
      className="map3d"
      data-ready={ready}
      data-nodes={graph.nodes.length}
      data-visible-nodes={visible.size}
      data-edges={showEdges ? edges.length : 0}
      data-focus={selectedPath ?? ''}
    >
      {impact && (
        <div className="map3d-banner glass" role="status" aria-label="Impact summary">
          <span>
            <strong>{impact.summary.symbols}</strong> changed {impact.summary.symbols === 1 ? 'symbol' : 'symbols'}
          </span>
          <span>
            <strong>{impactedFiles}</strong> impacted {impactedFiles === 1 ? 'file' : 'files'}
          </span>
          <ul className="map3d-legend" aria-label="Status colours">
            {statusOrder.map((status) => (
              <li key={status}>
                <span className="map3d-swatch" style={{ background: statusColors[status] }} aria-hidden="true" />
                {statusNames[status]}
              </li>
            ))}
          </ul>
        </div>
      )}

      <div className="map3d-stage">
        <SceneBoundary onFail={() => setFailed(true)}>
          <Suspense fallback={<Skeleton label="Loading the 3D map…" rows={5} />}>
            <Map3dCanvas
              graph={graph}
              visible={visible}
              edges={edges}
              selectedId={selected?.id}
              lines={lines}
              showLabels={showLabels}
              showEdges={showEdges}
              showClusters={showClusters}
              reducedMotion={prefersReducedMotion()}
              onSelect={onSelectPath}
              onReady={() => setReady(true)}
            />
          </Suspense>
        </SceneBoundary>
      </div>

      <div className="map3d-controls glass" role="group" aria-label="Map display">
        {flags.map(({ label, on, set }) => (
          <button key={label} type="button" aria-pressed={on} onClick={() => set(!on)}>
            {label}
          </button>
        ))}
        {statusOrder
          .filter((status) => present.has(status))
          .map((status) => (
            <button key={status} type="button" aria-pressed={!hidden.has(status)} onClick={() => toggle(status)}>
              <span className="map3d-swatch" style={{ background: statusColors[status] }} aria-hidden="true" />
              {statusNames[status]}
            </button>
          ))}
        <button type="button" className="map3d-switch" onClick={() => setListView(true)}>
          <List size={14} aria-hidden="true" /> List view
        </button>
      </div>

      {selected && (
        <div className="map3d-card glass" role="region" aria-label="Selected file" key={selected.id}>
          <code className="map3d-card-path">{selected.path}</code>
          <div className="map3d-card-meta">
            <span className={`map3d-badge map3d-badge-${selected.status}`}>{statusNames[selected.status as StatusFilter]}</span>
            {counts ? (
              <span>
                <span className="map3d-added">+{counts.added}</span> <span className="map3d-removed">−{counts.removed}</span>
              </span>
            ) : (
              <span className="map3d-muted">{patch?.state === 'loading' || !patch ? 'Reading lines…' : 'Line counts unavailable'}</span>
            )}
          </div>
          <div className="map3d-card-actions">
            <button type="button" onClick={() => onOpenDiff(selected.path)}>
              Open diff
            </button>
            <button type="button" onClick={() => onAskInChat(selected.path)}>
              Ask in chat
            </button>
          </div>
        </div>
      )}
    </div>
  );
}
