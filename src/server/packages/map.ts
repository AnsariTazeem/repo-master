// The package-level map of a revision: one node per package sized by file count, edges for imports between
// packages, never more nodes than the cap. Packages beyond the cap are folded into one aggregate node.
import type { PackageEdge } from './resolve.ts';
import type { PackageSummary, Workspace } from './workspace.ts';

export const defaultNodeCap = 200;
export const aggregateId = '\0others';

export interface MapNode {
  id: string;
  label: string;
  kind: 'package' | 'aggregate';
  fileCount: number;
  /** Packages folded into an aggregate node. */
  packages?: number;
  /** Changed files of the selected merge inside the package. */
  changedFiles?: number;
  /** True for packages the selected merge touches or that depend on a touched package. */
  highlighted?: boolean;
  /** `changed` for a package with changed files, `dependent` for one that depends on it. */
  role?: 'changed' | 'dependent';
}

export interface PackageMap {
  revision: string;
  nodes: MapNode[];
  edges: PackageEdge[];
  totalPackages: number;
  totalFiles: number;
  /** Packages and files folded into the aggregate node. */
  aggregated?: { packages: number; files: number };
  partial?: string;
}

export interface MapOptions {
  cap?: number;
  /** Repository paths changed by the selected merge. */
  changedPaths?: readonly string[];
  /** Packages that depend on the changed ones; computed by the caller from the workspace edges. */
  dependents?: readonly string[];
}

/** The package that owns each changed path, with the number of changed files in it. */
export function changedPackages(workspace: Pick<Workspace, 'resolver'>, changedPaths: readonly string[]): Map<string, number> {
  const counts = new Map<string, number>();
  for (const path of changedPaths) {
    const owner = workspace.resolver.packageOf(path);
    if (owner) counts.set(owner.path, (counts.get(owner.path) ?? 0) + 1);
  }
  return counts;
}

export function buildPackageMap(workspace: Workspace, { cap = defaultNodeCap, changedPaths = [], dependents = [] }: MapOptions = {}): PackageMap {
  const limit = Math.max(2, Math.floor(cap));
  const changed = changedPackages(workspace, changedPaths);
  const dependent = new Set(dependents);
  const priority = (pkg: PackageSummary) => (changed.has(pkg.path) ? 2 : dependent.has(pkg.path) ? 1 : 0);
  const ranked = [...workspace.packages].sort((a, b) => priority(b) - priority(a) || b.fileCount - a.fileCount || (a.path < b.path ? -1 : 1));
  const fits = ranked.length <= limit;
  const shown = fits ? ranked : ranked.slice(0, limit - 1);
  const hidden = fits ? [] : ranked.slice(limit - 1);
  const visible = new Set(shown.map((pkg) => pkg.path));

  const nodes: MapNode[] = shown.map((pkg) => ({
    id: pkg.path,
    label: pkg.name,
    kind: 'package',
    fileCount: pkg.fileCount,
    ...(changed.has(pkg.path) ? { changedFiles: changed.get(pkg.path), highlighted: true, role: 'changed' as const } : {}),
    ...(!changed.has(pkg.path) && dependent.has(pkg.path) ? { highlighted: true, role: 'dependent' as const } : {}),
  }));
  let aggregated: PackageMap['aggregated'];
  if (hidden.length) {
    const files = hidden.reduce((sum, pkg) => sum + pkg.fileCount, 0);
    aggregated = { packages: hidden.length, files };
    nodes.push({ id: aggregateId, label: `${hidden.length} more packages`, kind: 'aggregate', fileCount: files, packages: hidden.length });
  }

  const merged = new Map<string, PackageEdge>();
  for (const edge of workspace.edges) {
    const from = visible.has(edge.from) ? edge.from : aggregateId;
    const to = visible.has(edge.to) ? edge.to : aggregateId;
    if (from === to) continue;
    const key = `${from}\0${to}`;
    const known = merged.get(key);
    if (known) known.weight += edge.weight;
    else merged.set(key, { from, to, weight: edge.weight });
  }
  return {
    revision: workspace.revision,
    nodes,
    edges: [...merged.values()],
    totalPackages: workspace.packages.length,
    totalFiles: workspace.totalFiles,
    ...(aggregated ? { aggregated } : {}),
    ...(workspace.partial ? { partial: workspace.partial } : {}),
  };
}
