import type { ChangedPath } from '../server/git/landed-changes.ts';

export type ChangeStatus = ChangedPath['status'];

export interface FileGraphNode {
  /** Unique within the graph. A directory and a file can share a path across a type change. */
  id: string;
  kind: 'root' | 'directory' | 'file';
  /** Repository-relative path; `''` for the root. */
  path: string;
  label: string;
  parent?: string;
  status?: ChangeStatus;
  /** Nesting depth: 0 for the root. */
  column: number;
  /** Layout row in tree order: a folder comes before its subfolders, then its files. */
  row: number;
}

export interface FileGraphEdge {
  from: string;
  to: string;
}

export interface FileGraph {
  nodes: FileGraphNode[];
  /** Containment derived from the paths themselves; no other relationship is implied. */
  edges: FileGraphEdge[];
  rows: number;
  columns: number;
  /** Status counts for the whole inventory, including files left out of the preview. */
  counts: Record<ChangeStatus, number>;
  totalFiles: number;
  /** Files drawn in the graph: the first `limit` paths in path order. */
  shownFiles: number;
}

/** Most files drawn in the map; the Diff panel always lists the whole inventory. */
export const fileGraphPreviewLimit = 200;

export const fileGraphLayout = { rowHeight: 30, indent: 26, characterWidth: 7.4, padding: 14 } as const;

export const fileGraphNodeX = (column: number) =>
  fileGraphLayout.padding + 9 + column * fileGraphLayout.indent;

/** Canvas width that fits every label. Uses a loop so very large node lists cannot overflow the call stack. */
export function fileGraphWidth(nodes: Iterable<Pick<FileGraphNode, 'column' | 'label'>>) {
  const { characterWidth, padding } = fileGraphLayout;
  let width = 2 * padding;
  for (const node of nodes) {
    width = Math.max(width, fileGraphNodeX(node.column) + 16 + node.label.length * characterWidth + padding);
  }
  return width;
}

interface TreeDirectory {
  path: string;
  label: string;
  directories: Map<string, TreeDirectory>;
  files: ChangedPath[];
}

const directory = (path: string, label: string): TreeDirectory => ({
  path,
  label,
  directories: new Map(),
  files: [],
});

const byName = (left: string, right: string) => (left < right ? -1 : left > right ? 1 : 0);
const directoryId = (path: string) => `directory:${path}`;
const fileId = (path: string) => `file:${path}`;

/**
 * Groups landed paths by directory. A directory with no files and a single subdirectory is merged
 * into that subdirectory's node (`apps/meteor/client`) so deep paths stay readable.
 */
export function buildFileGraph(
  repositoryName: string,
  files: readonly ChangedPath[],
  limit = fileGraphPreviewLimit,
): FileGraph {
  const root = directory('', repositoryName);
  const counts: Record<ChangeStatus, number> = { A: 0, D: 0, M: 0, T: 0 };
  for (const file of files) counts[file.status] += 1;
  const shown =
    files.length > limit ? [...files].sort((left, right) => byName(left.path, right.path)).slice(0, limit) : files;

  for (const file of shown) {
    const segments = file.path.split('/');
    segments.pop();
    let current = root;
    for (const segment of segments) {
      let next = current.directories.get(segment);
      if (!next) {
        next = directory(current.path ? `${current.path}/${segment}` : segment, segment);
        current.directories.set(segment, next);
      }
      current = next;
    }
    current.files.push(file);
  }

  const nodes: FileGraphNode[] = [];
  const edges: FileGraphEdge[] = [];
  let rows = 0;
  let columns = 1;

  const place = (node: Omit<FileGraphNode, 'row'>) => {
    nodes.push({ ...node, row: rows++ });
    if (node.parent) edges.push({ from: node.parent, to: node.id });
    columns = Math.max(columns, node.column + 1);
  };

  const visit = (entry: TreeDirectory, parent: string | undefined, column: number, label: string) => {
    if (parent && !entry.files.length && entry.directories.size === 1) {
      const [only] = entry.directories.values();
      visit(only, parent, column, `${label}/${only.label}`);
      return;
    }

    const id = directoryId(entry.path);
    place({ id, kind: parent ? 'directory' : 'root', path: entry.path, label, parent, column });
    for (const name of [...entry.directories.keys()].sort(byName)) {
      visit(entry.directories.get(name)!, id, column + 1, name);
    }
    for (const file of [...entry.files].sort((left, right) => byName(left.path, right.path))) {
      place({
        id: fileId(file.path),
        kind: 'file',
        path: file.path,
        label: file.path.slice(file.path.lastIndexOf('/') + 1),
        parent: id,
        status: file.status,
        column: column + 1,
      });
    }
  };

  visit(root, undefined, 0, repositoryName);
  return { nodes, edges, rows, columns, counts, totalFiles: files.length, shownFiles: shown.length };
}

export interface FileSelection {
  /** Identifies the repository and merge the path was picked in. */
  scope: string;
  path: string;
}

export const fileSelectionScope = (repository: string | undefined, merge: number | undefined) =>
  `${repository}:${merge}`;

/**
 * The selected path, or undefined when the selection belongs to another repository or merge,
 * or the path is not in the current inventory (including an unavailable comparison).
 */
export function resolveSelectedPath(
  selection: FileSelection | undefined,
  scope: string,
  files: readonly Pick<ChangedPath, 'path'>[] | undefined,
) {
  if (!selection || selection.scope !== scope || !files) return undefined;
  return files.some((file) => file.path === selection.path) ? selection.path : undefined;
}

/** Drops a selection made in another repository or merge so it cannot return later. */
export const keepSelectionInScope = (selection: FileSelection | undefined, scope: string) =>
  selection && selection.scope === scope ? selection : undefined;

/** Scrolls the row for the path into view; returns whether a row was found. */
export function scrollRowIntoView(
  rows: Iterable<{ dataset: { path?: string }; scrollIntoView?: (options?: { block: 'nearest' }) => void }>,
  path: string | undefined,
) {
  if (!path) return false;
  for (const row of rows) {
    if (row.dataset.path !== path) continue;
    row.scrollIntoView?.({ block: 'nearest' });
    return true;
  }
  return false;
}

export const isSelectKey = (key: string) => key === 'Enter' || key === ' ' || key === 'Spacebar';
