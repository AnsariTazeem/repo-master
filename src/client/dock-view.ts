import type { ChangedPath } from '../server/git/landed-changes.ts';
import type { ImpactDependent, ImpactFinding, ImpactStep } from './api.ts';
import type { PatchHunk } from './api.ts';
import { changeVisible, type MapFilters } from './map-scene.ts';
import { plural } from './format.ts';

interface GroupLike {
  label: string;
  count: number;
  files: readonly { path: string; status: ChangedPath['status'] }[];
}

const statusWords = { A: 'added', D: 'deleted', M: 'edited', T: 'edited' } as const;

/** Up to four fact cards, one per largest group, each with a one-line breakdown of what changed. */
export function overviewFacts(groups: readonly GroupLike[], limit = 4): { title: string; line: string }[] {
  return groups.slice(0, limit).map((group) => {
    const counts = new Map<string, number>();
    for (const file of group.files) counts.set(statusWords[file.status], (counts.get(statusWords[file.status]) ?? 0) + 1);
    const breakdown = [...counts].map(([word, count]) => `${count} ${word}`).join(', ');
    return { title: group.label, line: `${plural(group.count, 'file')}${breakdown && group.files.length === group.count ? ` · ${breakdown}` : ''}` };
  });
}

export interface FolderGroup {
  folder: string;
  count: number;
  shown: ChangedPath[];
  hidden: number;
}

export const folderFileLimit = 5;

/** Changed files grouped by their folder, filtered by the search text and the change-type filters. */
export function groupChangedFiles(
  files: readonly ChangedPath[],
  query: string,
  filters: MapFilters,
  expanded: ReadonlySet<string> = new Set(),
): FolderGroup[] {
  const needle = query.trim().toLowerCase();
  const byFolder = new Map<string, ChangedPath[]>();
  for (const file of files) {
    if (!changeVisible(filters, file.status)) continue;
    if (needle && !file.path.toLowerCase().includes(needle)) continue;
    const folder = file.path.includes('/') ? file.path.slice(0, file.path.lastIndexOf('/')) : '.';
    byFolder.set(folder, [...(byFolder.get(folder) ?? []), file]);
  }
  return [...byFolder]
    .sort((a, b) => b[1].length - a[1].length || (a[0] < b[0] ? -1 : 1))
    .map(([folder, items]) => {
      const open = expanded.has(folder) || items.length <= folderFileLimit + 1;
      return { folder, count: items.length, shown: open ? items : items.slice(0, folderFileLimit), hidden: open ? 0 : items.length - folderFileLimit };
    });
}

export const hunkLabel = (index: number, total: number) => `Hunk ${index + 1} of ${total}`;

/** Added and removed line counts of a patch. */
export function patchCounts(hunks: readonly PatchHunk[]): { added: number; removed: number } {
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

export interface CallBox {
  id: string;
  role: string;
  name: string;
  path: string;
}

export interface CallPath {
  boxes: CallBox[];
  /** Relation words between neighbouring boxes. */
  arrows: string[];
  steps: ImpactStep[];
}

const boxName = (ref: ImpactStep['from']) => (ref.kind === 'file' || /\.[a-z0-9]+$/i.test(ref.name) ? ref.name : `${ref.name}()`);

/** The evidenced path from a dependent down through the changed code to what that code calls, as boxes joined by relations. */
export function callPath(dependent: ImpactDependent, dependency?: ImpactStep): CallPath {
  const own = dependent.path;
  const steps = dependency ? [...own, dependency] : own;
  const nodes = steps.length ? [steps[0].from, ...steps.map((step) => step.to)] : [dependent.node];
  const changed = own.length ? own.length : 0;
  const boxes = nodes.map((node, index) => ({
    id: node.id,
    name: boxName(node),
    path: node.path,
    role: index === 0 ? 'Caller' : index === changed ? 'Changed function' : index > changed ? 'Dependency' : 'Calls through',
  }));
  return { boxes, arrows: steps.map((step) => (step.kind === 'calls' ? 'calls' : step.kind.replace('-', ' '))), steps };
}

export const callPathTitle = (path: CallPath) => `${path.steps.length}-hop call path`;

export interface ImpactGroup {
  path: string;
  items: { finding: ImpactFinding; dependent: ImpactDependent }[];
}

const familyOf = (step: ImpactStep) => (step.kind === 'imports' || step.kind === 'reexports' || step.kind === 'lazy-imports' ? 'imports' : 'calls');

/** Dependents grouped by file, keeping those whose whole path passes the relationship and node-type filters. */
export function groupDependents(findings: readonly ImpactFinding[], filters: MapFilters): ImpactGroup[] {
  const groups = new Map<string, ImpactGroup>();
  for (const finding of findings) {
    for (const dependent of finding.dependents) {
      if (!filters.affected) continue;
      if (dependent.node.kind !== 'file' && !filters.functions) continue;
      if (dependent.node.kind === 'file' && !filters.files) continue;
      if (dependent.path.some((step) => !filters[familyOf(step)])) continue;
      const group = groups.get(dependent.node.path) ?? { path: dependent.node.path, items: [] };
      if (group.items.some((item) => item.dependent.node.id === dependent.node.id)) continue;
      group.items.push({ finding, dependent });
      groups.set(dependent.node.path, group);
    }
  }
  return [...groups.values()].sort((a, b) => b.items.length - a.items.length || (a.path < b.path ? -1 : 1));
}

const binaryExtensions = /\.(png|jpe?g|gif|webp|ico|bmp|pdf|zip|gz|tgz|tar|7z|woff2?|ttf|otf|eot|mp[34]|mov|webm|wasm|bin|exe|dll|so|dylib|jar)$/i;

/** Paths whose patch is expected to be unavailable because the file is binary. */
export const isBinaryPath = (path: string) => binaryExtensions.test(path);
