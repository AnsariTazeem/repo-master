import { buildImpactReport } from '../analysis/index.ts';
import type { GraphStore } from '../indexing/index.ts';
import { isSourcePath } from '../indexing/index.ts';
import { type PatchHunk, localGitPath, readFilePatch, readMergeInventory } from '../merges/index.ts';
import { type MergeRecord, type RepositoryComparisonInput, repositoryId } from '../repositories/index.ts';
import { buildPrompt, promptBudget, systemPrompt } from '../summary/index.ts';

const statusWords = { A: 'added', D: 'deleted', M: 'modified', T: 'type changed' } as const;

export interface SummaryInputOptions {
  gitRoot?: string;
  graph?: GraphStore;
  patchLimit?: number;
}

/** Reads what the model is asked about for one merge: its landed paths, changed lines and impact. */
export function summaryInput(repository: RepositoryComparisonInput, merge: MergeRecord, { gitRoot, graph, patchLimit }: SummaryInputOptions) {
  return async () => {
    const inventory = await readMergeInventory(gitRoot, repository, merge);
    const repositoryPath = localGitPath(gitRoot, repository);
    if (inventory.state !== 'available' || !repositoryPath) return undefined;
    const impact = await buildImpactReport(repository, merge, { gitRoot, graph });
    const ordered = [...inventory.files].sort((a, b) => Number(isSourcePath(b.path)) - Number(isSourcePath(a.path)));
    const hunks = new Map<string, PatchHunk[]>();
    for (const file of ordered.slice(0, promptBudget.hunkFiles)) {
      const patch = await readFilePatch(repositoryPath, merge.before, merge.landed, file.path, { maxBytes: patchLimit });
      if (patch.state === 'available') hunks.set(file.path, patch.hunks);
    }
    const files = ordered.map((file) => ({ path: file.path, status: statusWords[file.status] }));
    return {
      paths: new Set(files.map((file) => file.path)),
      system: systemPrompt,
      prompt: buildPrompt({
        repository: repositoryId(repository),
        merge: { number: merge.number, title: merge.title, author: merge.author, mergedAt: merge.mergedAt },
        files,
        hunks,
        impact,
      }),
    };
  };
}
