import type { ChangedPath } from '../server/git/landed-changes.ts';

export type SceneView = '2d' | '3d';

export interface MapFilters {
  files: boolean;
  functions: boolean;
  calls: boolean;
  imports: boolean;
  edited: boolean;
  added: boolean;
  deleted: boolean;
  affected: boolean;
}

export type FilterKey = keyof MapFilters;

export const defaultFilters: MapFilters = {
  files: true,
  functions: true,
  calls: true,
  imports: true,
  edited: true,
  added: true,
  deleted: true,
  affected: true,
};

export const filterLabels: Record<FilterKey, string> = {
  files: 'Files',
  functions: 'Functions',
  calls: 'Calls',
  imports: 'Imports',
  edited: 'Edited',
  added: 'Added',
  deleted: 'Deleted',
  affected: 'Affected',
};

/** Filters in popover order; the change filters apply only when a PR is selected. */
export const nodeFilterKeys: FilterKey[] = ['files', 'functions'];
export const relationFilterKeys: FilterKey[] = ['calls', 'imports'];
export const changeFilterKeys: FilterKey[] = ['edited', 'added', 'deleted', 'affected'];

/** Toolbar label: `Filters` while nothing is narrowed, else `Filters · Calls` naming what is still on. */
export function filterSummary(filters: MapFilters, withChanges: boolean): string {
  const keys = [...nodeFilterKeys, ...relationFilterKeys, ...(withChanges ? changeFilterKeys : [])];
  const active = keys.filter((key) => filters[key]);
  if (active.length === keys.length) return 'Filters';
  if (!active.length) return 'Filters · None';
  const names = active.slice(0, 2).map((key) => filterLabels[key]);
  return `Filters · ${names.join(', ')}${active.length > 2 ? ` +${active.length - 2}` : ''}`;
}

/** Whether a changed file passes the change-type filters. */
export function changeVisible(filters: MapFilters, status: ChangedPath['status']): boolean {
  if (status === 'A') return filters.added;
  if (status === 'D') return filters.deleted;
  return filters.edited;
}

export const changeLabels = { A: 'Added', D: 'Deleted', M: 'Edited', T: 'Edited' } as const;

/** Top-left chip: the branch and short revision, or the selected PR and its short revision. */
export function viewChip(options: { branch: string; revision?: string; merge?: number }): string {
  const short = options.revision?.slice(0, 7);
  if (options.merge) return short ? `PR #${options.merge} · ${short}` : `PR #${options.merge}`;
  return short ? `${options.branch} @ ${short}` : options.branch;
}

export interface TreeNameEntry {
  name: string;
  path: string;
  kind: 'directory' | 'file' | 'symlink' | 'submodule';
  fileCount: number;
}

export interface ScenePackage {
  id: string;
  name: string;
  path: string;
  /** Folder that holds the package: `''` for a top-level folder. */
  group: string;
  fileCount: number;
}

/** Folders that hold packages rather than being one themselves. */
export const packageContainers = new Set(['packages', 'apps', 'libs', 'services', 'modules', 'crates', 'plugins', 'projects']);
export const maxPackages = 40;

const byName = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

/** Packages are top-level folders, except that a container folder contributes its own subfolders. */
export function containersOf(root: readonly TreeNameEntry[]): string[] {
  return root.filter((entry) => entry.kind === 'directory' && packageContainers.has(entry.name)).map((entry) => entry.path);
}

export function collectPackages(
  root: readonly TreeNameEntry[],
  children: Readonly<Record<string, readonly TreeNameEntry[]>>,
): { packages: ScenePackage[]; omitted: number } {
  const all: ScenePackage[] = [];
  for (const entry of root) {
    if (entry.kind !== 'directory') continue;
    const inside = children[entry.path]?.filter((child) => child.kind === 'directory');
    if (packageContainers.has(entry.name) && inside?.length) {
      for (const child of inside) all.push({ id: child.path, name: child.name, path: child.path, group: entry.path, fileCount: child.fileCount });
    } else {
      all.push({ id: entry.path, name: entry.name, path: entry.path, group: '', fileCount: entry.fileCount });
    }
  }
  all.sort((a, b) => b.fileCount - a.fileCount || byName(a.path, b.path));
  const packages = all.slice(0, maxPackages);
  return { packages, omitted: all.length - packages.length };
}

export interface SceneLink {
  from: string;
  to: string;
}

/** Packages of one group form a tree in size order, three children per package; the group roots join the first root. */
export function packageLinks(packages: readonly ScenePackage[]): SceneLink[] {
  const byGroup = new Map<string, ScenePackage[]>();
  for (const pkg of packages) byGroup.set(pkg.group, [...(byGroup.get(pkg.group) ?? []), pkg]);
  const links: SceneLink[] = [];
  const roots: ScenePackage[] = [];
  for (const members of byGroup.values()) {
    roots.push(members[0]);
    members.forEach((pkg, index) => {
      if (index > 0) links.push({ from: members[Math.floor((index - 1) / 3)].id, to: pkg.id });
    });
  }
  for (const root of roots.slice(1)) links.push({ from: roots[0].id, to: root.id });
  return links;
}

/** Packages within `hops` links of `start`, mapped to their distance. Includes `start` at 0. */
export function neighborhood(links: readonly SceneLink[], start: string, hops: number): Map<string, number> {
  const adjacent = new Map<string, string[]>();
  for (const { from, to } of links) {
    adjacent.set(from, [...(adjacent.get(from) ?? []), to]);
    adjacent.set(to, [...(adjacent.get(to) ?? []), from]);
  }
  const reached = new Map<string, number>([[start, 0]]);
  let frontier = [start];
  for (let depth = 1; depth <= hops; depth += 1) {
    const next: string[] = [];
    for (const id of frontier) {
      for (const other of adjacent.get(id) ?? []) {
        if (reached.has(other)) continue;
        reached.set(other, depth);
        next.push(other);
      }
    }
    frontier = next;
  }
  return reached;
}

export const hopChoices = [1, 2, 3, 4, 5] as const;
export const defaultHops = 2;

export interface Point3 {
  x: number;
  y: number;
  z: number;
}

/** Stable value in [0, 1) for a string and a salt. */
export function hash01(text: string, salt = 0): number {
  let value = 2166136261 ^ salt;
  for (let index = 0; index < text.length; index += 1) {
    value ^= text.charCodeAt(index);
    value = Math.imul(value, 16777619);
  }
  value ^= value >>> 15;
  value = Math.imul(value, 2246822519);
  value ^= value >>> 13;
  return (value >>> 0) / 4294967296;
}

/** Package positions in a unit cube centred on the origin: the hub of each group near the middle, the rest around it. */
export function layoutPackages(packages: readonly ScenePackage[]): Map<string, Point3> {
  const positions = new Map<string, Point3>();
  const total = packages.length;
  packages.forEach((pkg, index) => {
    const angle = index * 2.399963 + hash01(pkg.id) * 0.4;
    const radius = index === 0 ? 0 : 0.18 + 0.27 * Math.sqrt(index / Math.max(1, total - 1));
    positions.set(pkg.id, {
      x: Math.cos(angle) * radius,
      y: Math.sin(angle) * radius * 0.8,
      z: (hash01(pkg.id, 7) - 0.5) * 0.6,
    });
  });
  return positions;
}

/** A point near a package for a file or symbol, stable for the same key. */
export function orbitPoint(center: Point3, key: string, spread = 0.07): Point3 {
  const angle = hash01(key, 3) * Math.PI * 2;
  const distance = spread * (0.5 + hash01(key, 5));
  return {
    x: center.x + Math.cos(angle) * distance,
    y: center.y + Math.sin(angle) * distance,
    z: center.z + (hash01(key, 9) - 0.5) * spread,
  };
}

export const sceneSize = { width: 1000, height: 620 } as const;

/** Screen position and size scale of a scene point. The 3D view turns the scene about the vertical axis with perspective. */
export function project(
  point: Point3,
  view: SceneView,
  yaw = 0.5,
  size: { width: number; height: number } = sceneSize,
): { x: number; y: number; scale: number } {
  const { width, height } = size;
  if (view === '2d') return { x: width / 2 + point.x * width * 0.95, y: height / 2 + point.y * height * 1.1, scale: 1 };
  const cos = Math.cos(yaw);
  const sin = Math.sin(yaw);
  const x = point.x * cos + point.z * sin;
  const z = point.z * cos - point.x * sin;
  const scale = 1 / (1 + z * 0.9);
  return { x: width / 2 + x * scale * width * 0.95, y: height / 2 + (point.y * scale + z * 0.12) * height * 1.1, scale };
}

/** Bottom row sentence under the canvas. */
export function statusLine(options: { shown: number; focusName?: string; neighbors?: number; omitted?: number }): string {
  const { shown, focusName, neighbors = 0, omitted = 0 } = options;
  if (focusName) {
    return `Focused on ${focusName} · ${neighbors} neighboring ${neighbors === 1 ? 'package' : 'packages'}`;
  }
  const more = omitted > 0 ? ` (${omitted} more not drawn)` : '';
  return `${shown} ${shown === 1 ? 'package' : 'packages'} shown${more} · Expand a package to see its files`;
}

/** The package that holds a path: the deepest package path that is a prefix of it. */
export function packageOf(packages: readonly ScenePackage[], path: string): ScenePackage | undefined {
  let best: ScenePackage | undefined;
  for (const pkg of packages) {
    if ((path === pkg.path || path.startsWith(`${pkg.path}/`)) && (!best || pkg.path.length > best.path.length)) best = pkg;
  }
  return best;
}

/** Whether a file path lies inside a folder (`''` is the whole repository). */
export const isInside = (path: string, folder: string) => !folder || path === folder || path.startsWith(`${folder}/`);

export const callName = (name: string, kind: string) =>
  kind === 'file' || kind === 'module' || /\.[a-z0-9]+$/i.test(name) ? name : `${name}()`;
