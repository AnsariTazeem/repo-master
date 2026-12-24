import type { Graph3dNode } from './graph-3d.ts';

type Entry = Pick<Graph3dNode, 'path' | 'kind' | 'id' | 'label'>;
export const withinFolder = (path: string, folder: string) => !folder || path === folder || path.startsWith(folder + '/');
const parent = (path: string) => path.slice(0, Math.max(0, path.lastIndexOf('/')));
const compare = (a: string, b: string) => a < b ? -1 : a > b ? 1 : 0;

/** Empty query browses direct children; a query searches the mapped, visible scope only. */
export function findMapEntries(nodes: readonly Entry[], available: ReadonlySet<string>, folder: string, query: string, limit = 24) {
  const term = query.trim().toLowerCase();
  const score = (entry: Entry) => {
    const name = entry.label.toLowerCase(), path = entry.path.toLowerCase();
    if (!term) return 1;
    if (path === term || name === term) return 0;
    if (name.startsWith(term)) return 1;
    if (name.includes(term)) return 2;
    return path.includes(term) ? 3 : 4;
  };
  const matches = nodes.filter(n => available.has(n.id) && n.path !== folder && withinFolder(n.path, folder)
    && (term ? score(n) < 4 : parent(n.path) === folder))
    .sort((a, b) => score(a) - score(b) || Number(a.kind !== 'directory') - Number(b.kind !== 'directory') || compare(a.path, b.path));
  return { rows: matches.slice(0, limit), total: matches.length };
}
