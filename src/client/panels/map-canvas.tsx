import { useEffect, useMemo, useRef, useState, type KeyboardEvent, type PointerEvent as ReactPointerEvent, type ReactNode } from 'react';
import { readTree, type ImpactFinding, type ImpactNodeRef, type ImpactStep, type RepositorySummary, type TreeEntry } from '../api.ts';
import type { ChangedPath } from '../../server/git/landed-changes.ts';
import { placeLabels, type Box } from '../label-layout.ts';
import { useLoad } from '../hooks.ts';
import type { ImpactSelection } from '../impact-graph.ts';
import {
  callName,
  changeFilterKeys,
  changeLabels,
  changeVisible,
  collectPackages,
  containersOf,
  defaultHops,
  filterLabels,
  filterSummary,
  hash01,
  hopChoices,
  layoutPackages,
  neighborhood,
  nodeFilterKeys,
  orbitPoint,
  packageLinks,
  packageOf,
  project,
  relationFilterKeys,
  sceneSize,
  statusLine,
  viewChip,
  type FilterKey,
  type MapFilters,
  type Point3,
  type SceneView,
  type ScenePackage,
} from '../map-scene.ts';
import { X } from 'lucide-react';
import { plural, statusLabels } from '../format.ts';

const maxFileNodes = 24;
const maxLabelled = 10;
/** Packages named on the canvas; the rest show their name on hover and to assistive technology. */
const maxPackageLabels = 12;

/** Reads the top-level folders, and the folders inside container folders, of one revision. */
async function loadPackages(repository: RepositorySummary, revision: string, signal: AbortSignal) {
  const root = await readTree(repository, revision, '', signal);
  const children: Record<string, TreeEntry[]> = {};
  await Promise.all(
    containersOf(root.entries).map(async (path) => {
      try {
        children[path] = (await readTree(repository, revision, path, signal)).entries;
      } catch {
        if (signal.aborted) throw new Error('aborted');
      }
    }),
  );
  return collectPackages(root.entries, children);
}

const stepFamily = (step: ImpactStep): 'imports' | 'calls' =>
  step.kind === 'imports' || step.kind === 'reexports' || step.kind === 'lazy-imports' ? 'imports' : 'calls';

interface SceneNode {
  id: string;
  kind: 'package' | 'file' | 'changed' | 'symbol-changed' | 'affected';
  label?: string;
  name: string;
  point: Point3;
  radius: number;
  color: string;
  /** Path used for focus and selection. */
  path?: string;
  status?: ChangedPath['status'];
  selectImpact?: ImpactSelection;
  dim?: boolean;
}

interface SceneEdge {
  id: string;
  from: Point3;
  to: Point3;
  kind: 'link' | 'calls' | 'imports';
  selected?: boolean;
  dim?: boolean;
}

const statusColors = { edited: '#f87171', added: '#4ade80', deleted: '#9ca3af', affected: '#fbbf24' } as const;
const colorOfStatus = (status: ChangedPath['status']) => (status === 'A' ? statusColors.added : status === 'D' ? statusColors.deleted : statusColors.edited);
const packageColor = (pkg: ScenePackage) => `hsl(${Math.round(hash01(pkg.group || pkg.id, 11) * 300 + 150) % 360} 75% 62%)`;

function useReducedMotion(): boolean {
  const [reduced, setReduced] = useState(() => window.matchMedia('(prefers-reduced-motion: reduce)').matches);
  useEffect(() => {
    const query = window.matchMedia('(prefers-reduced-motion: reduce)');
    const update = () => setReduced(query.matches);
    query.addEventListener('change', update);
    return () => query.removeEventListener('change', update);
  }, []);
  return reduced;
}

/** Blend factor from the flat to the turning view, eased over about 600 ms unless motion is reduced. */
function useMorph(view: SceneView, reduced: boolean): number {
  const target = view === '3d' ? 1 : 0;
  const [value, setValue] = useState(target);
  const current = useRef(value);
  useEffect(() => {
    if (reduced) {
      current.current = target;
      setValue(target);
      return;
    }
    let frame = 0;
    let last = performance.now();
    const step = (now: number) => {
      const delta = Math.min(50, now - last);
      last = now;
      const direction = Math.sign(target - current.current);
      const next = current.current + (direction * delta) / 600;
      current.current = direction > 0 ? Math.min(target, next) : Math.max(target, next);
      setValue(current.current);
      if (current.current !== target) frame = requestAnimationFrame(step);
    };
    frame = requestAnimationFrame(step);
    return () => cancelAnimationFrame(frame);
  }, [target, reduced]);
  return value;
}

type Popover = 'filters' | 'legend' | 'hops' | undefined;

export function MapCanvas({
  repository,
  revision,
  revisionState,
  mergeNumber,
  changed,
  findings,
  selectedPath,
  onSelectPath,
  onOpenDiff,
  onAskInChat,
  onClear,
  impactSelection,
  onSelectImpact,
  view,
  onView,
  filters,
  onToggleFilter,
  focus,
  hops,
  onFocus,
  onHops,
  expanded,
  onTogglePackage,
  onMergesFor,
}: {
  repository: RepositorySummary;
  revision?: string;
  revisionState: 'loading' | 'error' | 'ready';
  mergeNumber?: number;
  /** Landed files of the selected PR; empty without one. */
  changed: readonly ChangedPath[];
  /** Impact findings of the selected PR, when the analysis is available. */
  findings?: readonly ImpactFinding[];
  selectedPath?: string;
  onSelectPath: (path: string) => void;
  /** Opens the Diff of a landed file. */
  onOpenDiff: (path: string) => void;
  onAskInChat: (path: string) => void;
  /** Clears the selected file. */
  onClear: () => void;
  impactSelection?: ImpactSelection;
  onSelectImpact: (selection: ImpactSelection) => void;
  view: SceneView;
  onView: (view: SceneView) => void;
  filters: MapFilters;
  onToggleFilter: (key: FilterKey) => void;
  focus?: string;
  hops: number;
  onFocus: (path: string | undefined) => void;
  onHops: (hops: number) => void;
  expanded: readonly string[];
  onTogglePackage: (path: string) => void;
  onMergesFor: (path: string) => void;
}) {
  const [attempt, setAttempt] = useState(0);
  const loaded = useLoad(
    revision ? (signal) => loadPackages(repository, revision, signal) : undefined,
    `scene:${repository.id}:${revision}:${attempt}`,
  );
  const [popover, setPopover] = useState<Popover>();
  const reduced = useReducedMotion();
  const morph = useMorph(view, reduced);
  const [yaw, setYaw] = useState(0.5);
  const [camera, setCamera] = useState({ k: 1, x: 0, y: 0 });
  const drag = useRef<{ x: number; y: number; moved: boolean } | undefined>(undefined);
  const toolbar = useRef<HTMLDivElement>(null);
  const canvas = useRef<HTMLDivElement>(null);
  const legend = useRef<HTMLUListElement>(null);
  const [legendBox, setLegendBox] = useState<Box | undefined>(undefined);
  const [size, setSize] = useState<{ width: number; height: number }>(sceneSize);
  useEffect(() => {
    const element = canvas.current;
    if (!element) return;
    const measure = () => {
      const { width, height } = element.getBoundingClientRect();
      if (width > 0 && height > 0) setSize({ width: Math.round(width), height: Math.round(height) });
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => observer.disconnect();
  }, []);

  const packages = loaded?.state === 'ready' ? loaded.value.packages : [];
  const omitted = loaded?.state === 'ready' ? loaded.value.omitted : 0;
  const links = useMemo(() => packageLinks(packages), [packages]);
  const layout = useMemo(() => layoutPackages(packages), [packages]);

  // Files of expanded packages, read as each package is opened.
  const [files, setFiles] = useState<Record<string, TreeEntry[] | 'error'>>({});
  useEffect(() => setFiles({}), [repository.id, revision]);
  useEffect(() => {
    if (!revision) return;
    const missing = expanded.filter((path) => !files[path]);
    if (!missing.length) return;
    const request = new AbortController();
    for (const path of missing) {
      readTree(repository, revision, path, request.signal)
        .then((level) => setFiles((previous) => ({ ...previous, [path]: level.entries })))
        .catch(() => !request.signal.aborted && setFiles((previous) => ({ ...previous, [path]: 'error' })));
    }
    return () => request.abort();
  }, [expanded.join('\n'), revision, repository.id]);

  const focusPackage = focus ? packageOf(packages, focus) : undefined;
  const reach = focusPackage ? neighborhood(links, focusPackage.id, hops) : undefined;
  const focusName = focus ? (focusPackage && focusPackage.path === focus ? focusPackage.name : focus.split('/').at(-1)) : undefined;

  const centerOf = (path: string): Point3 => {
    const pkg = packageOf(packages, path);
    return (pkg && layout.get(pkg.id)) || { x: 0, y: 0.4, z: 0 };
  };
  const dimmed = (path: string) => {
    if (!reach) return false;
    const pkg = packageOf(packages, path);
    return !pkg || !reach.has(pkg.id);
  };

  const { nodes, edges } = useMemo(() => {
    const nodes: SceneNode[] = [];
    const edges: SceneEdge[] = [];
    for (const [index, link] of links.entries()) {
      const from = layout.get(link.from);
      const to = layout.get(link.to);
      if (!from || !to) continue;
      edges.push({ id: `link:${index}`, from, to, kind: 'link', dim: !!reach && !(reach.has(link.from) && reach.has(link.to)) });
    }
    const largest = Math.max(1, ...packages.map((pkg) => pkg.fileCount));
    const named = new Set(packages.slice(0, maxPackageLabels).map((pkg) => pkg.id));
    for (const pkg of packages) {
      nodes.push({
        id: `package:${pkg.id}`,
        kind: 'package',
        name: pkg.name,
        label: named.has(pkg.id) || expanded.includes(pkg.path) || reach?.has(pkg.id) ? pkg.name : undefined,
        path: pkg.path,
        point: layout.get(pkg.id)!,
        radius: 7 + 7 * Math.sqrt(pkg.fileCount / largest),
        color: packageColor(pkg),
        dim: !!reach && !reach.has(pkg.id),
      });
    }
    if (filters.files) {
      for (const path of expanded) {
        const entries = files[path];
        const pkg = packages.find((item) => item.path === path);
        if (!pkg || !entries || entries === 'error') continue;
        for (const entry of entries.slice(0, maxFileNodes)) {
          nodes.push({
            id: `file:${entry.path}`,
            kind: 'file',
            name: entry.name,
            path: entry.path,
            point: orbitPoint(layout.get(pkg.id)!, entry.path, 0.1),
            radius: entry.kind === 'directory' ? 4.5 : 3.5,
            color: packageColor(pkg),
            dim: !!reach && !reach.has(pkg.id),
          });
        }
      }
    }
    const filePoint = (path: string) => orbitPoint(centerOf(path), `changed:${path}`, 0.1);
    const pointOf = (ref: ImpactNodeRef) => (ref.kind === 'file' ? filePoint(ref.path) : orbitPoint(centerOf(ref.path), ref.id, 0.12));
    let labelled = 0;
    const visibleChanged = changed.filter((file) => filters.files && changeVisible(filters, file.status));
    for (const file of visibleChanged) {
      const name = file.path.split('/').at(-1)!;
      const point = filePoint(file.path);
      const show = labelled < maxLabelled;
      labelled += 1;
      nodes.push({
        id: `changed:${file.path}`,
        kind: 'changed',
        name,
        label: show ? `${changeLabels[file.status]} · ${name}` : undefined,
        path: file.path,
        status: file.status,
        point,
        radius: 6,
        color: colorOfStatus(file.status),
        dim: dimmed(file.path),
      });
    }
    const seen = new Set<string>();
    const selectedFinding = findings?.find((finding) => finding.changed.id === impactSelection?.endpoint);
    const selectedDependent = selectedFinding?.dependents.find((dependent) => dependent.node.id === impactSelection?.dependent);
    for (const finding of findings ?? []) {
      if (filters.functions && filters.edited && finding.changed.scope === 'symbol' && !seen.has(finding.changed.id)) {
        seen.add(finding.changed.id);
        nodes.push({
          id: `symbol:${finding.changed.id}`,
          kind: 'symbol-changed',
          name: finding.changed.name,
          label: `Edited · ${callName(finding.changed.name, finding.changed.kind)}`,
          path: finding.changed.path,
          point: pointOf(finding.changed),
          radius: 5,
          color: statusColors.edited,
          selectImpact: { endpoint: finding.changed.id },
          dim: dimmed(finding.changed.path),
        });
      }
      for (const dependent of finding.dependents) {
        const selected = selectedDependent === dependent;
        if (filters.affected) {
          for (const step of dependent.path) {
            const family = stepFamily(step);
            if (!filters[family]) continue;
            const id = `step:${step.from.id}>${step.to.id}:${step.kind}`;
            if (seen.has(id)) continue;
            seen.add(id);
            edges.push({
              id,
              from: pointOf(step.from),
              to: pointOf(step.to),
              kind: family,
              selected: selectedDependent?.path.includes(step),
              dim: dimmed(step.from.path) && dimmed(step.to.path),
            });
          }
        }
        if (filters.functions && filters.affected && !seen.has(dependent.node.id)) {
          seen.add(dependent.node.id);
          nodes.push({
            id: `affected:${dependent.node.id}`,
            kind: 'affected',
            name: dependent.node.name,
            label: labelled < maxLabelled * 2 || selected ? `Affected · ${callName(dependent.node.name, dependent.node.kind)}` : undefined,
            path: dependent.node.path,
            point: pointOf(dependent.node),
            radius: 5.5,
            color: statusColors.affected,
            selectImpact: { endpoint: finding.changed.id, dependent: dependent.node.id },
            dim: dimmed(dependent.node.path),
          });
        }
      }
    }
    return { nodes, edges };
  }, [packages, links, layout, files, expanded, changed, findings, filters, reach, impactSelection]);

  const place = (point: Point3) => {
    const flat = project(point, '2d', yaw, size);
    const turning = project(point, '3d', yaw, size);
    return {
      x: flat.x + (turning.x - flat.x) * morph,
      y: flat.y + (turning.y - flat.y) * morph,
      scale: flat.scale + (turning.scale - flat.scale) * morph,
    };
  };

  useEffect(() => {
    const list = legend.current;
    const host = canvas.current;
    if (!list || !host) {
      setLegendBox(undefined);
      return;
    }
    const a = list.getBoundingClientRect();
    const b = host.getBoundingClientRect();
    const next = { left: a.left - b.left, right: a.right - b.left, top: a.top - b.top, bottom: a.bottom - b.top };
    setLegendBox((old) => (old && old.left === next.left && old.right === next.right && old.top === next.top && old.bottom === next.bottom ? old : next));
  });

  const labels = placeLabels(
    nodes.flatMap((node) => {
      if (!node.label) return [];
      const at = place(node.point);
      const r = node.radius * at.scale;
      const active = node.selectImpact?.dependent ? node.selectImpact.dependent === impactSelection?.dependent : node.path !== undefined && node.path === focus;
      const priority = (active ? 4 : 0) + (node.kind === 'package' ? 2 : node.kind === 'symbol-changed' ? 3 : node.kind === 'changed' ? 1 : 0);
      return [{ id: node.id, text: node.label, x: at.x, y: at.y, below: r + 14, above: r + 8, priority }];
    }),
    size.width,
    size.height,
    legendBox ? [legendBox] : [],
  );

  const closePopover = () => {
    setPopover(undefined);
    toolbar.current?.querySelector<HTMLElement>('[aria-expanded="true"]')?.focus();
  };
  const onKeyDown = (event: KeyboardEvent) => {
    if (event.key === 'Escape' && popover) {
      event.stopPropagation();
      closePopover();
      return;
    }
    if (!(event.target instanceof SVGElement) && event.target !== event.currentTarget) return;
    const pan = 40;
    const moves: Record<string, [number, number]> = { ArrowLeft: [pan, 0], ArrowRight: [-pan, 0], ArrowUp: [0, pan], ArrowDown: [0, -pan] };
    if (moves[event.key] && event.target instanceof SVGSVGElement) {
      event.preventDefault();
      setCamera((c) => ({ ...c, x: c.x + moves[event.key][0], y: c.y + moves[event.key][1] }));
    } else if (event.key === '+' || event.key === '=') setCamera((c) => ({ ...c, k: Math.min(4, c.k * 1.2) }));
    else if (event.key === '-') setCamera((c) => ({ ...c, k: Math.max(0.4, c.k / 1.2) }));
  };

  const onPointerDown = (event: ReactPointerEvent<SVGSVGElement>) => {
    if (event.button !== 0) return;
    drag.current = { x: event.clientX, y: event.clientY, moved: false };
  };
  const onPointerMove = (event: ReactPointerEvent<SVGSVGElement>) => {
    const start = drag.current;
    if (!start || !(event.buttons & 1)) return;
    const dx = event.clientX - start.x;
    const dy = event.clientY - start.y;
    if (!start.moved && Math.hypot(dx, dy) < 4) return;
    start.moved = true;
    start.x = event.clientX;
    start.y = event.clientY;
    if (view === '3d') setYaw((value) => value + dx * 0.006);
    setCamera((c) => ({ ...c, x: view === '3d' ? c.x : c.x + dx, y: c.y + dy }));
  };
  const endDrag = () => {
    // The click that ends a drag still reads the moved flag, so it is cleared afterwards.
    setTimeout(() => {
      drag.current = undefined;
    }, 0);
  };
  const fit = () => {
    setCamera({ k: 1, x: 0, y: 0 });
    setYaw(0.5);
  };

  const hasPr = mergeNumber !== undefined;
  const chip = viewChip({ branch: repository.defaultBranch, revision, merge: mergeNumber });

  let body: ReactNode;
  if (revisionState === 'error' || loaded?.state === 'error') {
    body = (
      <div className="scene-message" role="alert">
        <strong>The map could not be drawn</strong>
        <p>The folders of this revision could not be read.</p>
        <button type="button" onClick={() => setAttempt((value) => value + 1)}>
          Retry
        </button>
      </div>
    );
  } else if (revisionState === 'loading' || (revision && (!loaded || loaded.state === 'loading'))) {
    body = <SceneSkeleton />;
  } else if (!revision || !packages.length) {
    body = (
      <div className="scene-message" role="status">
        <strong>Nothing to map yet</strong>
        <p>{revision ? 'This revision has no folders to draw.' : 'This repository has no recorded revision to map yet.'}</p>
      </div>
    );
  } else {
    body = (
      <svg
        className="scene"
        viewBox={`0 0 ${size.width} ${size.height}`}
        role="group"
        aria-label={`${view === '2d' ? 'Flat' : 'Turning'} graph of ${plural(packages.length, 'package')}`}
        tabIndex={0}
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={endDrag}
        onPointerLeave={endDrag}
        onWheel={(event) => setCamera((c) => ({ ...c, k: Math.min(4, Math.max(0.4, c.k * (event.deltaY < 0 ? 1.1 : 1 / 1.1))) }))}
      >
        {view === '2d' && (
          <g className="scene-grid" aria-hidden="true" style={{ opacity: 1 - morph }}>
            {Array.from({ length: Math.ceil(size.width / 50) + 1 }, (_, index) => (
              <path key={`v${index}`} d={`M${index * 50} 0V${size.height}`} />
            ))}
            {Array.from({ length: Math.ceil(size.height / 50) + 1 }, (_, index) => (
              <path key={`h${index}`} d={`M0 ${index * 50}H${size.width}`} />
            ))}
          </g>
        )}
        <g transform={`translate(${camera.x} ${camera.y}) translate(${size.width / 2} ${size.height / 2}) scale(${camera.k}) translate(${-size.width / 2} ${-size.height / 2})`}>
          <g className="scene-edges" aria-hidden="true">
            {edges.map((edge) => {
              const a = place(edge.from);
              const b = place(edge.to);
              return (
                <line
                  key={edge.id}
                  className={`scene-edge scene-edge-${edge.kind}${edge.selected ? ' is-selected' : ''}${edge.dim ? ' is-dim' : ''}`}
                  x1={a.x}
                  y1={a.y}
                  x2={b.x}
                  y2={b.y}
                  markerEnd={edge.kind === 'link' ? undefined : 'url(#scene-arrow)'}
                />
              );
            })}
          </g>
          <defs>
            <marker id="scene-arrow" viewBox="0 0 8 8" refX="7" refY="4" markerWidth="6" markerHeight="6" orient="auto">
              <path d="M0 0L8 4L0 8z" fill="currentColor" />
            </marker>
          </defs>
          {[...nodes].sort((a, b) => place(b.point).scale - place(a.point).scale).map((node) => {
            const labelAt = labels.get(node.id);
            const at = place(node.point);
            const r = node.radius * at.scale;
            const focused = node.path !== undefined && node.path === focus;
            const active = node.kind === 'changed' ? node.path === selectedPath : node.selectImpact?.dependent ? node.selectImpact.dependent === impactSelection?.dependent && node.selectImpact.endpoint === impactSelection.endpoint : node.selectImpact ? node.selectImpact.endpoint === impactSelection?.endpoint && !impactSelection.dependent : false;
            const activate = () => {
              if (drag.current?.moved) return;
              if (node.kind === 'package') {
                if (focused) {
                  onFocus(undefined);
                  if (expanded.includes(node.path!)) onTogglePackage(node.path!);
                } else {
                  onFocus(node.path);
                  if (!expanded.includes(node.path!)) onTogglePackage(node.path!);
                }
              } else if (node.kind === 'changed') {
                onFocus(node.path);
                onSelectPath(node.path!);
              } else if (node.selectImpact) {
                onSelectImpact(node.selectImpact);
                onFocus(node.path);
              } else {
                onFocus(node.path);
              }
            };
            const description =
              node.kind === 'package'
                ? `${node.name}, package${focused ? ', focused' : ''}. ${expanded.includes(node.path!) ? 'Press to collapse' : 'Press to expand and focus'}`
                : node.label ?? node.name;
            return (
              <g
                key={node.id}
                className={`scene-node scene-${node.kind}${node.dim ? ' is-dim' : ''}${focused || active ? ' is-active' : ''}`}
                data-node={node.kind}
                data-path={node.path}
                data-status={node.status}
                transform={`translate(${at.x} ${at.y})`}
                role="button"
                tabIndex={node.dim ? -1 : 0}
                aria-label={description}
                aria-pressed={focused || active}
                onClick={activate}
                onKeyDown={(event) => {
                  if (event.key !== 'Enter' && event.key !== ' ') return;
                  event.preventDefault();
                  activate();
                }}
              >
                <title>{node.label ?? node.name}</title>
                {node.kind === 'package' ? (
                  <>
                    <circle r={r} fill="none" stroke={node.color} strokeWidth={2} />
                    <circle r={r * 0.35} fill={node.color} />
                  </>
                ) : node.kind === 'file' ? (
                  <circle r={r} fill={node.color} />
                ) : (
                  <>
                    <circle r={r + 4} fill="none" stroke={node.color} strokeOpacity={0.5} />
                    <circle r={r} fill={node.color} />
                  </>
                )}
                {node.label && labelAt && (view === '2d' || node.kind !== 'package' || focused || reach) && (
                  <text
                    className={`scene-label scene-label-${node.kind}`}
                    x={labelAt.dx}
                    y={labelAt.dy}
                    textAnchor="middle"
                    style={node.kind === 'package' ? undefined : { fill: node.color }}
                  >
                    {node.label}
                  </text>
                )}
              </g>
            );
          })}
        </g>
      </svg>
    );
  }

  const ready = loaded?.state === 'ready';
  const selectedFile = selectedPath ? changed.find((file) => file.path === selectedPath) : undefined;
  const neighbors = reach ? reach.size - 1 : 0;
  const status = statusLine({ shown: packages.length, omitted, focusName, neighbors });

  return (
    <div
      className="map-card"
      onKeyDown={onKeyDown}
      data-ready={ready}
      data-view={view}
      data-nodes={nodes.length}
      data-highlight={changed.length > 0}
      data-focus={focus ?? ''}
    >
      <div className="map-canvas" data-view={view} ref={canvas}>
        {body}
        <div className="canvas-chips">
          <code className="chip chip-mono">{chip}</code>
          {focusName && <span className="chip">{focusName}</span>}
          {focusName && (
            <button type="button" className="chip chip-button" aria-haspopup="dialog" aria-expanded={popover === 'hops'} onClick={() => setPopover(popover === 'hops' ? undefined : 'hops')}>
              {plural(hops, 'hop')}
            </button>
          )}
        </div>
        <div className="canvas-toolbar" ref={toolbar} role="toolbar" aria-label="Map controls">
          <button type="button" aria-haspopup="dialog" aria-expanded={popover === 'filters'} onClick={() => setPopover(popover === 'filters' ? undefined : 'filters')}>
            {filterSummary(filters, hasPr)}
          </button>
          <button type="button" aria-haspopup="dialog" aria-expanded={popover === 'legend'} onClick={() => setPopover(popover === 'legend' ? undefined : 'legend')}>
            Legend
          </button>
          <button type="button" aria-pressed={view === '2d'} onClick={() => onView('2d')}>
            2D
          </button>
          <button type="button" aria-pressed={view === '3d'} onClick={() => onView('3d')}>
            3D
          </button>
        </div>
        {popover === 'filters' && (
          <div className="popover popover-filters" role="dialog" aria-label="Graph filters">
            <h3>Graph filters</h3>
            <FilterGroup title="Node types" keys={nodeFilterKeys} filters={filters} onToggle={onToggleFilter} />
            <FilterGroup title="Relationships" keys={relationFilterKeys} filters={filters} onToggle={onToggleFilter} />
            {hasPr && <FilterGroup title="Changes" keys={changeFilterKeys} filters={filters} onToggle={onToggleFilter} />}
            <button type="button" className="popover-done" autoFocus onClick={closePopover}>
              Done
            </button>
          </div>
        )}
        {popover === 'legend' && (
          <div className="popover popover-legend" role="dialog" aria-label="Graph legend">
            <h3>Graph legend</h3>
            <ul>
              <li>
                <span className="mark mark-package" aria-hidden="true" />
                <span>
                  <strong>Package</strong>
                  <small>A folder of code. Colour groups its files in 3D and a ring marks it in 2D.</small>
                </span>
              </li>
              <li>
                <span className="mark mark-file" aria-hidden="true" />
                <span>
                  <strong>File</strong>
                  <small>A file inside an opened package.</small>
                </span>
              </li>
              <li>
                <span className="mark mark-symbol" aria-hidden="true" />
                <span>
                  <strong>Symbol</strong>
                  <small>A function or class changed or affected by the selected PR.</small>
                </span>
              </li>
              <li>
                <span className="mark mark-link" aria-hidden="true" />
                <span>
                  <strong>Package link</strong>
                  <small>A line joining packages that sit in the same group.</small>
                </span>
              </li>
              <li>
                <span className="mark mark-dependency" aria-hidden="true" />
                <span>
                  <strong>Directed dependency</strong>
                  <small>An arrow from the code that depends to the code it depends on.</small>
                </span>
              </li>
              {hasPr &&
                (['edited', 'added', 'deleted', 'affected'] as const).map((key) => (
                  <li key={key}>
                    <span className="mark mark-dot" style={{ background: statusColors[key] }} aria-hidden="true" />
                    {key === 'affected' ? 'Affected path' : filterLabels[key]}
                  </li>
                ))}
            </ul>
            <button type="button" className="popover-done" autoFocus onClick={closePopover}>
              Close legend
            </button>
          </div>
        )}
        {popover === 'hops' && (
          <div className="popover popover-hops" role="dialog" aria-label="Focus depth">
            <h3>Focus depth</h3>
            <div className="chip-row" role="group" aria-label="Hops from the focus">
              {hopChoices.map((choice) => (
                <button key={choice} type="button" className="toggle-chip" aria-pressed={hops === choice} onClick={() => onHops(choice)}>
                  {plural(choice, 'hop')}
                </button>
              ))}
            </div>
            <button type="button" onClick={() => onHops(defaultHops)} disabled={hops === defaultHops}>
              Return to {defaultHops} hops
            </button>
            <button type="button" className="popover-done" autoFocus onClick={closePopover}>
              Done
            </button>
          </div>
        )}
        {hasPr && ready && (
          <ul ref={legend} className="canvas-legend" aria-label="Colours in use">
            {([
              ['edited', 'Edited'],
              ['added', 'Added'],
              ['affected', 'Affected path'],
            ] as const).map(([key, label]) => (
              <li key={key} className="chip">
                <span className="mark mark-dot" style={{ background: statusColors[key] }} aria-hidden="true" />
                {label}
              </li>
            ))}
          </ul>
        )}
        {selectedFile && (
          <div className="canvas-card" role="region" aria-label="Selected file" key={selectedFile.path}>
            <div className="canvas-card-head">
              <code title={selectedFile.path}>{selectedFile.path}</code>
              <button type="button" className="icon-button" aria-label="Close file details" onClick={onClear}>
                <X size={14} aria-hidden="true" />
              </button>
            </div>
            <p className="canvas-card-meta">
              <span className={`status status-${selectedFile.status}`}>{statusLabels[selectedFile.status]}</span>
            </p>
            <div className="canvas-card-actions">
              <button type="button" onClick={() => onOpenDiff(selectedFile.path)}>
                Open diff
              </button>
              <button type="button" onClick={() => onAskInChat(selectedFile.path)}>
                Ask in chat
              </button>
            </div>
          </div>
        )}
      </div>
      <div className="canvas-status">
        <p role="status">
          {ready ? status : loaded?.state === 'error' ? 'The map is unavailable' : 'Reading the repository…'}
          {ready && Object.values(files).includes('error') && ' · Some folders could not be read'}
        </p>
        {focus && (
          <button type="button" onClick={() => onMergesFor(focus)}>
            Merges for {focusName}
          </button>
        )}
        <button type="button" onClick={fit}>
          Fit graph
        </button>
      </div>
    </div>
  );
}

function FilterGroup({ title, keys, filters, onToggle }: { title: string; keys: FilterKey[]; filters: MapFilters; onToggle: (key: FilterKey) => void }) {
  return (
    <section aria-label={title}>
      <h4>{title}</h4>
      <div className="chip-row">
        {keys.map((key) => (
          <button key={key} type="button" className="toggle-chip filter-chip" aria-pressed={filters[key]} onClick={() => onToggle(key)}>
            {filterLabels[key]}
          </button>
        ))}
      </div>
    </section>
  );
}

function SceneSkeleton() {
  return (
    <div className="scene-skeleton" role="status" aria-busy="true">
      <span className="sr-only">Reading the repository…</span>
      {[18, 42, 66, 30, 54, 76, 24].map((left, index) => (
        <span key={index} className="scene-skeleton-dot" aria-hidden="true" style={{ left: `${left}%`, top: `${20 + ((index * 23) % 55)}%` }} />
      ))}
    </div>
  );
}
