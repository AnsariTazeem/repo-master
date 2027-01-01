import type { MapNode, PackageMap } from '../server/packages/map.ts';

export type { MapNode, PackageMap };

/** Repositories with at least this many files open on the package map; smaller ones keep the file map, which samples their tree. */
export const largeRepositoryFiles = 20_000;

export const usesPackageMap = (map: Pick<PackageMap, 'totalFiles'>) => map.totalFiles >= largeRepositoryFiles;

/** Packages opened when a merged PR is selected: only those with changed files. */
export const openedForMerge = (nodes: readonly MapNode[]) => nodes.filter((node) => node.role === 'changed').map((node) => node.id);

/** Names at the outgoing and incoming detected package links, for the expanded package. */
export function packageLinks(map: Pick<PackageMap, 'nodes' | 'edges'>, id: string) {
  const label = new Map(map.nodes.map((node) => [node.id, node.kind === 'aggregate' ? 'one or more grouped packages' : node.label]));
  const name = (other: string) => label.get(other) ?? other;
  return {
    uses: map.edges.filter((edge) => edge.from === id).map((edge) => name(edge.to)).sort(),
    usedBy: map.edges.filter((edge) => edge.to === id).map((edge) => name(edge.from)).sort(),
  };
}

/** The file path relative to its package, for the expanded file list. */
export const insidePackage = (packagePath: string, path: string) => (path.startsWith(`${packagePath}/`) ? path.slice(packagePath.length + 1) : path);
