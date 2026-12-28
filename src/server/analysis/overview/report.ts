import type { ChangedPath } from '../../git/index.ts';
import { type FileKind, type GraphNode, type GraphStore, fileKind } from '../../indexing/index.ts';
import type { MergeRecord, RepositoryComparisonInput } from '../../repositories/index.ts';
import { countLandedLines } from '../../git/index.ts';
import { localGitPath, readMergeInventory } from '../../merges/index.ts';
import { buildImpactReport } from '../impact/report.ts';
import { coverageStatement, groupFiles, sourceLanguage, type CoverageStatement, type FileGroup, type UnanalyzedSource } from './groups.ts';

export interface OverviewSymbol {
  id: string;
  name: string;
  kind: GraphNode['kind'];
  /** `removed` symbols exist only in the before revision. */
  side: 'landed' | 'removed';
}

export interface OverviewSymbols {
  path: string;
  symbols: OverviewSymbol[];
}

export interface OverviewReport {
  repository: string;
  merge: number;
  comparison: { before: string; landed: string };
  state: 'available';
  /** One line: repository, PR, and the short before and landed revisions. */
  scope: string;
  /** Pull request title, author and merge time when the catalog records them. */
  title?: string;
  author?: string;
  mergedAt?: string;
  /** Short labels of the base and merge revisions. */
  baseLabel: string;
  mergeLabel: string;
  changedFiles: number;
  /** Lines added and removed across the landed range; absent when Git data cannot be read. */
  additions?: number;
  deletions?: number;
  /** Languages of the changed files, most common first. */
  languages: string[];
  groups: FileGroup<ChangedPath>[];
  /** Changed symbols per source file, for files read from the index. */
  symbols: OverviewSymbols[];
  coverage: CoverageStatement;
}

export type OverviewResult =
  | OverviewReport
  | { repository: string; merge: number; comparison: OverviewReport['comparison']; state: 'unavailable'; reason: string };

export const shortRevision = (revision: string) => revision.slice(0, 7);

export async function buildOverviewReport(
  repository: RepositoryComparisonInput,
  merge: MergeRecord,
  options: { gitRoot?: string; graph?: GraphStore },
): Promise<OverviewResult> {
  const inventory = await readMergeInventory(options.gitRoot, repository, merge);
  const base = { repository: inventory.repository, merge: merge.number, comparison: inventory.comparison };
  if (inventory.state === 'unavailable') return { ...base, state: 'unavailable', reason: inventory.reason };

  const impact = await buildImpactReport(repository, merge, { gitRoot: options.gitRoot, graph: options.graph });
  if (impact.state === 'unavailable') return { ...base, state: 'unavailable', reason: impact.reason };

  const groups = groupFiles(inventory.files);
  const kinds = new Map(inventory.files.map((file) => [file.path, fileKind(file.path)] as const));
  const sourceFiles = inventory.files.filter((file) => kinds.get(file.path) === 'code-indexed');
  const analyzed = new Set(impact.findings.filter((finding) => finding.traversal === 'indexed').map((finding) => finding.changed.path));

  const tally = <Key extends string>(entries: Iterable<Key>) => {
    const counts = new Map<Key, number>();
    for (const entry of entries) counts.set(entry, (counts.get(entry) ?? 0) + 1);
    return counts;
  };
  const unanalyzed: UnanalyzedSource[] = [...tally(sourceFiles.filter((file) => !analyzed.has(file.path)).map((file) => sourceLanguage(file.path)))].map(([language, count]) => ({ language, count }));
  const listedLanguages: UnanalyzedSource[] = [...tally(inventory.files.filter((file) => kinds.get(file.path) === 'code-other').map((file) => sourceLanguage(file.path)))].map(([language, count]) => ({ language, count }));
  const fileLevel: Partial<Record<FileKind, number>> = Object.fromEntries(tally([...kinds.values()].filter((kind) => kind !== 'code-indexed' && kind !== 'code-other')));

  const sourcePaths = new Set(sourceFiles.map((file) => file.path));
  const symbols = new Map<string, OverviewSymbol[]>();
  for (const finding of impact.findings) {
    const { changed } = finding;
    if (changed.scope !== 'symbol' || !sourcePaths.has(changed.path)) continue;
    symbols.set(changed.path, [
      ...(symbols.get(changed.path) ?? []),
      { id: changed.id, name: changed.name, kind: changed.kind, side: changed.side === 'before' ? 'removed' : 'landed' },
    ]);
  }

  const counts = await readLineCounts(options.gitRoot, repository, merge);
  const languages = [...tally(inventory.files.map((file) => sourceLanguage(file.path)))].sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1)).map(([language]) => language);

  return {
    ...base,
    state: 'available',
    ...(merge.title ? { title: merge.title } : {}),
    ...(merge.author ? { author: merge.author } : {}),
    ...(merge.mergedAt ? { mergedAt: merge.mergedAt } : {}),
    baseLabel: shortRevision(merge.before),
    mergeLabel: shortRevision(merge.landed),
    ...counts,
    languages,
    scope: `${base.repository} · PR #${merge.number} · ${shortRevision(merge.before)} → ${shortRevision(merge.landed)}`,
    changedFiles: inventory.files.length,
    groups,
    symbols: [...symbols].map(([path, entries]) => ({ path, symbols: entries })).sort((left, right) => (left.path < right.path ? -1 : 1)),
    coverage: coverageStatement({
      changedFiles: inventory.files.length,
      sourceFiles: sourceFiles.length,
      analyzedFiles: sourceFiles.filter((file) => analyzed.has(file.path)).length,
      unanalyzed,
      listedLanguages,
      fileLevel,
      analyzedLanguages: sourceFiles.filter((file) => analyzed.has(file.path)).map((file) => sourceLanguage(file.path)),
    }),
  };
}

async function readLineCounts(gitRoot: string | undefined, repository: RepositoryComparisonInput, merge: MergeRecord) {
  const path = localGitPath(gitRoot, repository);
  if (!path) return {};
  try {
    return await countLandedLines(path, merge.before, merge.landed);
  } catch {
    return {};
  }
}
