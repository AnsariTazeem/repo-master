import { statusNames, type Graph3dNode } from './graph-3d.ts';

/** Counts only mapped descendants that survive the current filters, never a repository total. */
export function visibleFolderFileCounts(nodes: readonly Pick<Graph3dNode,'kind'|'path'>[]) {
  const counts = new Map<string,number>();
  for (const node of nodes) {
    if (node.kind !== 'file') continue;
    for (let slash = node.path.lastIndexOf('/'); slash > 0; slash = node.path.lastIndexOf('/', slash - 1)) {
      const parent = node.path.slice(0, slash);
      counts.set(parent, (counts.get(parent) ?? 0) + 1);
    }
  }
  return counts;
}

export function mapHoverText(node: Pick<Graph3dNode,'kind'|'path'|'label'|'status'>, counts: ReadonlyMap<string,number>) {
  const files = counts.get(node.path) ?? 0;
  const detail = node.kind === 'directory'
    ? 'Folder · ' + files + (files === 1 ? ' file shown' : ' files shown')
    : node.status === 'other' ? 'File' : 'File · ' + statusNames[node.status];
  // For a root entry the name already is the complete path.
  return { name: node.label, path: node.path === node.label ? '' : node.path, detail };
}
