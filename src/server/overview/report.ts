import type { ChangedPath } from '../git/landed-changes.ts';
import { isSourcePath } from '../graph/revision-files.ts';
import type { GraphStore } from '../graph/graph-store.ts';
import type { GraphNode } from '../graph/types.ts';
import type { MergeRecord, RepositoryRecord } from '../merges/catalog.ts';
import { readMergeInventory } from '../merges/inventory.ts';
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
  changedFiles: number;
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
  repository: RepositoryRecord,
  merge: MergeRecord,
  options: { gitRoot?: string; graph?: GraphStore },
): Promise<OverviewResult> {
  const inventory = await readMergeInventory(options.gitRoot, repository, merge);
  const base = { repository: inventory.repository, merge: merge.number, comparison: inventory.comparison };
  if (inventory.state === 'unavailable') return { ...base, state: 'unavailable', reason: inventory.reason };

  const impact = await buildImpactReport(repository, merge, { gitRoot: options.gitRoot, graph: options.graph });
  if (impact.state === 'unavailable') return { ...base, state: 'unavailable', reason: impact.reason };

  const groups = groupFiles(inventory.files);
  const sourceFiles = groups.find((group) => group.id === 'source')?.files ?? [];
  const analyzed = new Set(impact.findings.filter((finding) => finding.traversal === 'indexed').map((finding) => finding.changed.path));

  const unanalyzed = new Map<string, UnanalyzedSource>();
  for (const file of sourceFiles) {
    if (analyzed.has(file.path)) continue;
    const language = sourceLanguage(file.path);
    const cause = isSourcePath(file.path) ? 'index' : 'language';
    const known = unanalyzed.get(`${cause}:${language}`) ?? { language, count: 0, cause };
    known.count += 1;
    unanalyzed.set(`${cause}:${language}`, known);
  }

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

  return {
    ...base,
    state: 'available',
    scope: `${base.repository} · PR #${merge.number} · ${shortRevision(merge.before)} → ${shortRevision(merge.landed)}`,
    changedFiles: inventory.files.length,
    groups,
    symbols: [...symbols].map(([path, entries]) => ({ path, symbols: entries })).sort((left, right) => (left.path < right.path ? -1 : 1)),
    coverage: coverageStatement({
      changedFiles: inventory.files.length,
      sourceFiles: sourceFiles.length,
      analyzedFiles: sourceFiles.filter((file) => analyzed.has(file.path)).length,
      unanalyzed: [...unanalyzed.values()],
      analyzedLanguages: sourceFiles.filter((file) => analyzed.has(file.path)).map((file) => sourceLanguage(file.path)),
    }),
  };
}
