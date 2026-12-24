import type { ChangedPath } from '../server/git/landed-changes.ts';

import type { MapLayout, WorkspaceMapLayout } from './map-layouts.ts';
import { layoutFolderAtlas } from './map-folder-layout.ts';

export type NodeStatus = 'changed' | 'added' | 'deleted' | 'impacted' | 'other';
export type StatusFilter = Exclude<NodeStatus, 'other'>;
export type Vec3 = readonly [number, number, number];

export interface Graph3dNode {
  id: string;
  kind: 'file' | 'directory';
  path: string;
  label: string;
  status: NodeStatus;
  /** Index into `Graph3d.clusters`. */
  cluster: number;
  position: Vec3;
  /** Where the same node sits in the flat layout: on the plane z = 0. */
  flat: Vec3;
  size: number;
}

export interface Graph3dEdge {
  from: string;
  to: string;
  kind: 'parent' | 'impact';
}

export interface Graph3dCluster {
  /** Top-level directory; `''` holds files at the repository root. */
  name: string;
  label: string;
  color: string;
  /** Lighter tint of `color` for the cluster name, readable on the dark scene. */
  labelColor: string;
  center: Vec3;
  /** Actual top-level folder region on the alternative atlas. */
  bounds?: { left: number; right: number; top: number; bottom: number };
  /** Circle around the cluster's nodes in the flat layout. */
  ring: { center: Vec3; radius: number };
}

export interface MapCoverage {
  /** Unique paths known to this inventory/report; changed takes precedence over potential impact. */
  changed: { shown: number; total: number };
  dependents: { shown: number; total: number };
  /** Neutral files in the collected tree sample, not a count for the entire repository. */
  context: { shown: number; total: number };
  /** Unique cross-file reference pairs from the evidence, not symbols or paths. */
  references: { shown: number; total: number };
}

export interface Graph3d {
  layout?: MapLayout;
  nodes: Graph3dNode[];
  edges: Graph3dEdge[];
  clusters: Graph3dCluster[];
  /** Landed files left out because the graph is bounded. */
  omittedFiles: number;
  coverage: MapCoverage;
}

export interface Graph3dInput {
  layout?: MapLayout;
  files: readonly ChangedPath[];
  /** Files that depend on changed code; shown as impacted when they did not change themselves. */
  impacted?: readonly string[];
  /** Changed file to dependent file; only drawn when both ends are in the graph. */
  impactEdges?: readonly { from: string; to: string }[];
  /** Lines changed per path, when known. */
  lines?: ReadonlyMap<string, number>;
  /** Files of the whole repository; shown as `other` unless they also changed or are impacted. */
  repositoryFiles?: readonly string[];
}

export const graph3dLimits = { files: 200, impacted: 100, nodes: 1000, radius: 60, flatRadius: 110, edges: 4000 } as const;

export const statusColors: Record<Exclude<NodeStatus, 'other'>, string> = {
  changed: '#ef4444',
  added: '#22c55e',
  impacted: '#f59e0b',
  deleted: '#6b7280',
};
export const otherColor = '#94a3b8';
export const otherName = 'Other';
export const statusOrder: StatusFilter[] = ['changed', 'added', 'deleted', 'impacted'];
export const statusNames: Record<StatusFilter, string> = {
  changed: 'Changed',
  added: 'Added',
  deleted: 'Deleted',
  impacted: 'May be affected',
};

const goldenAngle = Math.PI * (3 - Math.sqrt(5));
const round = (value: number) => Math.round(value * 1000) / 1000;
const byName = (left: string, right: string) => (left < right ? -1 : left > right ? 1 : 0);

export const fileId = (path: string) => `file:${path}`;
export const directoryId = (path: string) => `directory:${path}`;

/** Cluster colour: a hue stepped by the golden angle so neighbours stay distinct for any count. */
export function clusterColor(index: number, lightness = 0.55): string {
  const hue = (index * 137.508) % 360;
  const s = 0.6;
  const l = lightness;
  const a = s * Math.min(l, 1 - l);
  const channel = (n: number) => {
    const k = (n + hue / 30) % 12;
    const value = l - a * Math.max(-1, Math.min(k - 3, 9 - k, 1));
    return Math.round(value * 255).toString(16).padStart(2, '0');
  };
  return `#${channel(0)}${channel(8)}${channel(4)}`;
}

export function statusOf(status: ChangedPath['status']): StatusFilter {
  return status === 'A' ? 'added' : status === 'D' ? 'deleted' : 'changed';
}

export const statusColor = (status: NodeStatus) => (status === 'other' ? otherColor : statusColors[status]);

/** Sphere radius from the number of lines changed, between 0.6 and 1.6; 0.6 when unknown. */
export function nodeSize(lines?: number): number {
  if (!lines || lines <= 0) return 0.6;
  return round(Math.min(1.6, 0.6 + Math.log10(1 + lines) * 0.4));
}

/** Point `index` of `count` on a unit sphere, spread by the golden angle. */
function spherePoint(index: number, count: number): [number, number, number] {
  const y = count === 1 ? 0 : 1 - (2 * (index + 0.5)) / count;
  const ring = Math.sqrt(Math.max(0, 1 - y * y));
  const angle = index * goldenAngle;
  return [Math.cos(angle) * ring, y, Math.sin(angle) * ring];
}

/** Point `index` of `count` on a unit disc, spread by the golden angle. */
function discPoint(index: number, count: number): [number, number, number] {
  const radius = Math.sqrt((index + 0.5) / count);
  const angle = index * goldenAngle;
  return [Math.cos(angle) * radius, Math.sin(angle) * radius, 0];
}

const topLevel = (path: string) => (path.includes('/') ? path.slice(0, path.indexOf('/')) : '');

/** The inventory is independent of the chosen layout. */
function buildInventory(input: Graph3dInput): Graph3d {
  const { files, impacted = [], impactEdges = [], lines, repositoryFiles = [] } = input;
  const changed = new Map<string, ChangedPath>();
  for (const file of files) changed.set(file.path, file);
  const changedPaths = [...changed.keys()].sort(byName);
  const dependentPaths = new Set(impacted);
  const impactedOnly = [...dependentPaths].filter((path) => !changed.has(path)).sort(byName);

  const entries: Array<{ path: string; status: NodeStatus }> = [];
  for (const path of changedPaths.slice(0, graph3dLimits.files)) {
    entries.push({ path, status: statusOf(changed.get(path)!.status) });
  }
  for (const path of impactedOnly.slice(0, graph3dLimits.impacted)) entries.push({ path, status: 'impacted' });
  // The complete inventories decide status; presentation limits decide whether a file is drawn.
  // An out-of-budget change or dependent must never re-enter the graph as a neutral context file.
  const contextPaths = [...new Set(repositoryFiles)].filter((path) => !changed.has(path) && !dependentPaths.has(path)).sort(byName);
  for (const path of contextPaths) entries.push({ path, status: 'other' });

  const directories = new Set<string>();
  const included: typeof entries = [];
  for (const entry of entries) {
    const segments = entry.path.split('/');
    segments.pop();
    const needed: string[] = [];
    for (let depth = 1; depth <= segments.length; depth += 1) {
      const path = segments.slice(0, depth).join('/');
      if (!directories.has(path)) needed.push(path);
    }
    if (directories.size + included.length >= graph3dLimits.nodes) break;
    if (directories.size + included.length + needed.length + 1 > graph3dLimits.nodes) continue;
    for (const path of needed) directories.add(path);
    included.push(entry);
  }
  const shownChangedCount = included.filter((entry) => entry.status !== 'impacted' && entry.status !== 'other').length;
  // Placement follows the path order, so the same file keeps its place whichever files are highlighted.
  included.sort((left, right) => byName(left.path, right.path));

  const clusterNames = [...new Set(included.map((entry) => topLevel(entry.path)))].sort(byName);
  const clusterRadius = Math.min(graph3dLimits.radius * 0.55, 12 + 5 * Math.sqrt(clusterNames.length));
  const clusters: Graph3dCluster[] = clusterNames.map((name, index) => {
    const [x, y, z] = spherePoint(index, clusterNames.length);
    return {
      name,
      label: name || '(root)',
      color: clusterColor(index),
      labelColor: clusterColor(index, 0.78),
      center: [round(x * clusterRadius), round(y * clusterRadius), round(z * clusterRadius)],
      ring: { center: [0, 0, 0], radius: 0 },
    };
  });
  const clusterIndex = new Map(clusterNames.map((name, index) => [name, index]));

  const nodes: Graph3dNode[] = [
    ...[...directories].sort(byName).map((path) => ({
      id: directoryId(path),
      kind: 'directory' as const,
      path,
      label: path.slice(path.lastIndexOf('/') + 1),
      status: 'other' as const,
      cluster: clusterIndex.get(path.split('/', 1)[0])!,
      position: [0, 0, 0] as Vec3,
      flat: [0, 0, 0] as Vec3,
      size: 0.45,
    })),
    ...included.map((entry) => ({
      id: fileId(entry.path),
      kind: 'file' as const,
      path: entry.path,
      label: entry.path.slice(entry.path.lastIndexOf('/') + 1),
      status: entry.status,
      cluster: clusterIndex.get(topLevel(entry.path))!,
      position: [0, 0, 0] as Vec3,
      flat: [0, 0, 0] as Vec3,
      size: entry.status === 'impacted' ? 0.7 : nodeSize(lines?.get(entry.path)),
    })),
  ];

  const edges: Graph3dEdge[] = [];
  for (const node of nodes) {
    const slash = node.path.lastIndexOf('/');
    if (slash > 0) edges.push({ from: directoryId(node.path.slice(0, slash)), to: node.id, kind: 'parent' });
  }
  const known = new Set(nodes.map((node) => node.id));
  const seen = new Map<string, Set<string>>();
  let totalReferences = 0;
  let shownReferences = 0;
  for (const edge of impactEdges) {
    const from = fileId(edge.from);
    const to = fileId(edge.to);
    if (from === to) continue;
    const targets = seen.get(from) ?? new Set<string>();
    if (targets.has(to)) continue;
    if (!seen.has(from)) seen.set(from, targets);
    targets.add(to);
    totalReferences++;
    if (edges.length >= graph3dLimits.edges || !known.has(from) || !known.has(to)) continue;
    shownReferences++;
    edges.push({ from, to, kind: 'impact' });
  }

  return { nodes, edges, clusters, omittedFiles: changedPaths.length - shownChangedCount, coverage: {
    changed: { shown: shownChangedCount, total: changedPaths.length },
    dependents: { shown: included.filter((entry) => entry.status === 'impacted').length, total: impactedOnly.length },
    context: { shown: included.filter((entry) => entry.status === 'other').length, total: contextPaths.length },
    references: { shown: shownReferences, total: totalReferences },
  } };
}

function positionGraph(graph: Graph3d, mode: MapLayout): Graph3d {
  const { nodes, edges, clusters } = graph;
  if (mode === 'folders') {
    layoutFolderAtlas(nodes, clusters);
  } else {
    layout(nodes, edges, clusters, false);
    layout(nodes, edges, clusters, true);
    ringClusters(nodes, clusters);
  }
  return { ...graph, layout: mode };
}

/** The same input always gives the same positions. */
export function buildGraph3d(input: Graph3dInput): Graph3d {
  return positionGraph(buildInventory(input), input.layout ?? 'refined');
}

/** One bounded inventory per workspace. Produce a set of coordinates only on
 * first use of that layout. Returning to it reuses those coordinates rather
 * than running force relaxation again. Only the current layout is rendered. */
export function workspaceGraphLayouts(input: Omit<Graph3dInput, 'layout'>) {
  const source = buildInventory(input);
  const views = new Map<WorkspaceMapLayout, Graph3d>();
  return (mode: WorkspaceMapLayout): Graph3d => {
    const existing = views.get(mode);
    if (existing) return existing;
    const view = positionGraph({
      ...source,
      nodes: source.nodes.map(node => ({ ...node })),
      clusters: source.clusters.map(cluster => ({ ...cluster, ring: { ...cluster.ring } })),
    }, mode);
    views.set(mode, view);
    return view;
  };
}

const iterations = 30;

/** Places nodes around their cluster centre, then relaxes them with repulsion and edge attraction. The flat layout keeps every node on the plane z = 0. */
function layout(nodes: Graph3dNode[], edges: readonly Graph3dEdge[], clusters: readonly Graph3dCluster[], flat: boolean) {
  const axes = flat ? 2 : 3;
  const position = new Float64Array(nodes.length * 3);
  const members = clusters.map(() => [] as number[]);
  nodes.forEach((node, index) => members[node.cluster].push(index));
  // Flat clusters sit on a disc; each keeps room for its own members.
  const flatCenters = flat ? flatClusterCenters(clusters.length, members) : [];
  const centerOf = (cluster: number): Vec3 => (flat ? flatCenters[cluster] : clusters[cluster].center);
  members.forEach((group, clusterIndex) => {
    const center = centerOf(clusterIndex);
    const spread = (flat ? 1.3 : 1.1) * Math.sqrt(group.length) + 2;
    group.forEach((nodeIndex, slot) => {
      const [x, y, z] = flat ? discPoint(slot, group.length) : spherePoint(slot, group.length);
      position[nodeIndex * 3] = center[0] + x * spread;
      position[nodeIndex * 3 + 1] = center[1] + y * spread;
      position[nodeIndex * 3 + 2] = center[2] + z * spread;
    });
  });

  const indexOf = new Map(nodes.map((node, index) => [node.id, index]));
  const links = edges.map((edge) => [indexOf.get(edge.from)!, indexOf.get(edge.to)!] as const);
  const force = new Float64Array(nodes.length * 3);
  for (let step = 0; step < iterations; step += 1) {
    force.fill(0);
    for (let a = 0; a < nodes.length; a += 1) {
      for (let b = a + 1; b < nodes.length; b += 1) {
        let dx = position[a * 3] - position[b * 3];
        let dy = position[a * 3 + 1] - position[b * 3 + 1];
        let dz = flat ? 0 : position[a * 3 + 2] - position[b * 3 + 2];
        let distance = Math.hypot(dx, dy, dz);
        if (distance < 0.01) {
          dx = ((a + 1) % 3) - 1 + 0.1;
          dy = ((b + 2) % 3) - 1;
          dz = flat ? 0 : 0.5;
          distance = Math.hypot(dx, dy, dz);
        }
        const push = 6 / (distance * distance + 1) / distance;
        force[a * 3] += dx * push;
        force[b * 3] -= dx * push;
        force[a * 3 + 1] += dy * push;
        force[b * 3 + 1] -= dy * push;
        force[a * 3 + 2] += dz * push;
        force[b * 3 + 2] -= dz * push;
      }
    }
    for (const [from, to] of links) {
      const delta = [0, 1, 2].map((axis) => (axis < axes ? position[to * 3 + axis] - position[from * 3 + axis] : 0));
      const distance = Math.hypot(...delta) || 0.01;
      const pull = 0.08 * (distance - 3);
      for (let axis = 0; axis < axes; axis += 1) {
        force[from * 3 + axis] += (delta[axis] / distance) * pull;
        force[to * 3 + axis] -= (delta[axis] / distance) * pull;
      }
    }
    nodes.forEach((node, index) => {
      const center = centerOf(node.cluster);
      for (let axis = 0; axis < axes; axis += 1) force[index * 3 + axis] += 0.04 * (center[axis] - position[index * 3 + axis]);
      const length = Math.hypot(force[index * 3], force[index * 3 + 1], force[index * 3 + 2]);
      const scale = length > 1.5 ? 1.5 / length : 1;
      for (let axis = 0; axis < axes; axis += 1) position[index * 3 + axis] += force[index * 3 + axis] * scale;
    });
  }

  nodes.forEach((node, index) => {
    let [x, y, z] = [position[index * 3], position[index * 3 + 1], flat ? 0 : position[index * 3 + 2]];
    const length = Math.hypot(x, y, z);
    const limit = (flat ? graph3dLimits.flatRadius : graph3dLimits.radius) - node.size;
    if (length > limit) [x, y, z] = [(x / length) * limit, (y / length) * limit, (z / length) * limit];
    if (flat) node.flat = [round(x), round(y), 0];
    else node.position = [round(x), round(y), round(z)];
  });
}

/** Cluster centres on a disc, with more room for clusters that hold more nodes. */
function flatClusterCenters(count: number, members: readonly number[][]): Vec3[] {
  const reach = Math.min(graph3dLimits.flatRadius * 0.62, 14 + 7 * Math.sqrt(count));
  return members.map((_, index) => {
    const [x, y] = discPoint(index, count);
    return [round(x * reach), round(y * reach), 0] as Vec3;
  });
}

/** Rings around each cluster in the flat layout, from where its nodes ended up. */
function ringClusters(nodes: readonly Graph3dNode[], clusters: Graph3dCluster[]) {
  clusters.forEach((cluster, clusterIndex) => {
    const group = nodes.filter((node) => node.cluster === clusterIndex);
    if (!group.length) return;
    const cx = group.reduce((total, node) => total + node.flat[0], 0) / group.length;
    const cy = group.reduce((total, node) => total + node.flat[1], 0) / group.length;
    const radius = group.reduce((largest, node) => Math.max(largest, Math.hypot(node.flat[0] - cx, node.flat[1] - cy) + node.size), 0);
    cluster.ring = { center: [round(cx), round(cy), 0], radius: round(radius + 2) };
  });
}

export interface NodeFilters {
  statuses?: ReadonlySet<NodeStatus>;
  languages?: ReadonlySet<string>;
  folders?: ReadonlySet<string>;
}

/** Language label of a file, taken from its extension; empty for files without one. */
export function languageOf(path: string): string {
  const name = path.slice(path.lastIndexOf('/') + 1);
  const dot = name.lastIndexOf('.');
  return dot > 0 ? name.slice(dot + 1).toLowerCase() : '';
}

/** Ids of nodes that pass every filter; each set lists the values that are switched off. Directories follow the folder filter only. */
export function filterNodeIds(graph: Graph3d, hidden: NodeFilters): Set<string> {
  return new Set(
    graph.nodes
      .filter((node) => {
        if (hidden.folders?.has(graph.clusters[node.cluster].name)) return false;
        if (node.kind === 'directory') return true;
        return !hidden.statuses?.has(node.status) && !hidden.languages?.has(languageOf(node.path));
      })
      .map((node) => node.id),
  );
}

/** Statuses that occur among the nodes, in legend order. */
export function presentStatuses(graph: Graph3d): NodeStatus[] {
  const found = new Set(graph.nodes.filter((node) => node.kind === 'file').map((node) => node.status));
  return ([...statusOrder, 'other'] as NodeStatus[]).filter((status) => found.has(status));
}

/** Ids of the files that carry a change or an impact. */
export function highlightedIds(graph: Graph3d): Set<string> {
  return new Set(graph.nodes.filter((node) => node.kind === 'file' && node.status !== 'other').map((node) => node.id));
}

/** Changes whenever the highlighted set changes, so the camera frames the set once it is known. */
export function highlightKey(merge: number | undefined, highlighted: ReadonlySet<string>): string {
  if (merge === undefined) return '';
  return `${merge}:${[...highlighted].sort().join('|')}`;
}

/** Ids of nodes that stay drawn: everything except nodes whose status filter is switched off. */
export function visibleNodeIds(graph: Graph3d, hidden: ReadonlySet<NodeStatus>): Set<string> {
  return new Set(graph.nodes.filter((node) => !hidden.has(node.status)).map((node) => node.id));
}

export function visibleEdges(graph: Graph3d, visible: ReadonlySet<string>, options: { impact: boolean }): Graph3dEdge[] {
  return graph.edges.filter(
    (edge) => visible.has(edge.from) && visible.has(edge.to) && (options.impact || edge.kind === 'parent'),
  );
}

/** Edge hops from `start` to every node it can reach, ignoring edge direction. */
export function bfsDistances(edges: readonly Pick<Graph3dEdge, 'from' | 'to'>[], start: string): Map<string, number> {
  const next = new Map<string, string[]>();
  for (const edge of edges) {
    next.set(edge.from, [...(next.get(edge.from) ?? []), edge.to]);
    next.set(edge.to, [...(next.get(edge.to) ?? []), edge.from]);
  }
  const distance = new Map([[start, 0]]);
  const queue = [start];
  for (let head = 0; head < queue.length; head += 1) {
    for (const neighbour of next.get(queue[head]) ?? []) {
      if (distance.has(neighbour)) continue;
      distance.set(neighbour, distance.get(queue[head])! + 1);
      queue.push(neighbour);
    }
  }
  return distance;
}

/** The focused node and its direct neighbours; everything else is dimmed. Empty when nothing is focused. */
export function focusNeighbourhood(edges: readonly Pick<Graph3dEdge, 'from' | 'to'>[], focus: string | undefined): Set<string> {
  if (!focus) return new Set();
  return new Set([...bfsDistances(edges, focus)].filter(([, hops]) => hops <= 1).map(([id]) => id));
}

/** Radius of the sphere around the graph's nodes, used to frame them. */
export function boundingRadius(positions: readonly Vec3[]): number {
  return positions.reduce((largest, [x, y, z]) => Math.max(largest, Math.hypot(x, y, z)), 1);
}

export const cameraFov = 50;

/** Camera position that frames a graph of the given radius from a slight angle. */
export function initialCameraPosition(radius: number): Vec3 {
  const distance = (radius / Math.sin((cameraFov * Math.PI) / 360)) * 1.1;
  return [round(distance * 0.35), round(distance * 0.25), round(distance * 0.9)];
}

/** Centre and distance that frame the given positions in a camera with the field of view above. */
export function frameDistance(positions: readonly Vec3[]): { center: Vec3; distance: number } {
  if (!positions.length) return { center: [0, 0, 0], distance: 20 };
  const sum = positions.reduce<[number, number, number]>((total, [x, y, z]) => [total[0] + x, total[1] + y, total[2] + z], [0, 0, 0]);
  const center: Vec3 = [sum[0] / positions.length, sum[1] / positions.length, sum[2] / positions.length];
  const radius = positions.reduce((largest, [x, y, z]) => Math.max(largest, Math.hypot(x - center[0], y - center[1], z - center[2])), 0);
  const distance = ((radius + 4) / Math.sin((cameraFov * Math.PI) / 360)) * 1.05;
  return { center, distance: Math.max(14, round(distance)) };
}

/** Lines added and removed in a patch, used for the node card. */
export function patchLineCounts(hunks: readonly { lines: readonly { kind: 'context' | 'add' | 'remove' }[] }[]) {
  let added = 0;
  let removed = 0;
  for (const hunk of hunks) {
    for (const line of hunk.lines) {
      if (line.kind === 'add') added += 1;
      else if (line.kind === 'remove') removed += 1;
    }
  }
  return { added, removed };
}
