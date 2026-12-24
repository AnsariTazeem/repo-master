import type { Graph3dNode, Graph3dCluster, Vec3 } from './graph-3d.ts';

type Rect = { left: number; right: number; top: number; bottom: number };
type Member = { node: Graph3dNode; children: Member[]; weight: number };
const center = (b: Rect): Vec3 => [(b.left + b.right) / 2, (b.top + b.bottom) / 2, 0];
const ordered = (a: Member, b: Member) => a.node.path < b.node.path ? -1 : a.node.path > b.node.path ? 1 : 0;

/**
 * Split along the longer side near half the weight. Prefix sums mean a split needs
 * no scans or copies of siblings. Every sibling gets a disjoint cell. Ordering by
 * path rather than status makes a PR highlight a paint change, not a relayout.
 */
function tile<T>(items: readonly T[], weight: (item: T) => number, bounds: Rect, place: (item: T, cell: Rect) => void) {
  if (!items.length) return;
  const prefix = [0];
  for (const item of items) prefix.push(prefix[prefix.length - 1] + weight(item));
  const split = (first: number, end: number, b: Rect) => {
    if (end - first === 1) { place(items[first], b); return; }
    const middle = (prefix[first] + prefix[end]) / 2;
    let low = first + 1, high = end - 1;
    while (low < high) {
      const m = (low + high) >>> 1;
      if (prefix[m] < middle) low = m + 1; else high = m;
    }
    const at = low > first + 1 && middle - prefix[low - 1] < prefix[low] - middle ? low - 1 : low;
    const ratio = (prefix[at] - prefix[first]) / (prefix[end] - prefix[first]);
    if (b.right - b.left >= b.top - b.bottom) {
      const x = b.left + ratio * (b.right - b.left);
      split(first, at, { ...b, right: x });
      split(at, end, { ...b, left: x });
    } else {
      const y = b.top - ratio * (b.top - b.bottom);
      split(first, at, { ...b, bottom: y });
      split(at, end, { ...b, top: y });
    }
  };
  split(0, items.length, bounds);
}

/** Layout only: never infer, filter or rewrite nodes or relationship paths here.
 * The plane is a folder atlas; its 3D version shares x/z landmarks, height
 * encoding folder depth (not importance, number of changes or impact).
 */
export function layoutFolderAtlas(nodes: Graph3dNode[], clusters: Graph3dCluster[]) {
  const members: Member[] = nodes.map(node => ({ node, children: [], weight: 1 }));
  const directories = new Map(members.filter(m => m.node.kind === 'directory').map(m => [m.node.path, m]));
  const groups = clusters.map((cluster) => ({ cluster, roots: [] as Member[], weight: 0 }));
  const parents = new Map<Member, Member>();
  for (const m of members) {
    const slash = m.node.path.lastIndexOf('/');
    const parent = slash < 0 ? undefined : directories.get(m.node.path.slice(0, slash));
    if (parent && parent.node.cluster === m.node.cluster) {
      parent.children.push(m); parents.set(m, parent);
    } else groups[m.node.cluster].roots.push(m);
    groups[m.node.cluster].weight++;
  }
  // A directory's name is necessarily shorter than any child path.
  for (const m of [...members].sort((a, b) => b.node.path.length - a.node.path.length)) {
    const p = parents.get(m);
    if (p) p.weight += m.weight;
  }
  const place = (m: Member, b: Rect, depth: number) => {
    const setPoint = (cell: Rect) => {
      const point = center(cell);
      m.node.flat = point;
      m.node.position = [point[0], Math.min(12, 2.4 * Math.log2(depth + 1)), -point[1]];
    };
    if (!m.children.length) { setPoint(b); return; }
    // Reserve one cell for the directory's own marker too. No two path
    // segments share a coordinate, even along a single-child chain.
    const children = [m, ...m.children.sort(ordered)];
    tile(children, child => child === m ? 1 : child.weight, b,
      (child, cell) => child === m ? setPoint(cell) : place(child, cell, depth + 1));
  };
  const radius = Math.min(44, Math.max(8, Math.sqrt(nodes.length) * 1.55));
  tile(groups.filter(group => group.weight), g => g.weight,
    { left: -radius, right: radius, top: radius * 0.75, bottom: -radius * 0.75 },
    (group, raw) => {
      const gap = Math.min(0.5, (raw.right - raw.left) * 0.07, (raw.top - raw.bottom) * 0.07);
      const cell = { left: raw.left + gap, right: raw.right - gap, top: raw.top - gap, bottom: raw.bottom + gap };
      const mid = center(cell);
      group.cluster.bounds = cell;
      group.cluster.center = [mid[0], 0, -mid[1]];
      group.cluster.ring = { center: mid, radius: Math.hypot(cell.right - mid[0], cell.top - mid[1]) };
      tile(group.roots.sort(ordered), root => root.weight, cell, (root, b) => place(root, b, 0));
    });
}
