import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { type ChangedPath, countLandedLinesByPath, inspectLandedChanges } from '../git/index.ts';
import { type MergeRecord, type RepositoryComparisonInput, isRepositoryNamePair, repositoryId } from '../repositories/index.ts';

export interface PinnedComparison {
  before: string;
  landed: string;
}

interface InventoryBase {
  repository: string;
  merge: number;
  comparison: PinnedComparison;
}

export type MergeInventory =
  | (InventoryBase & { state: 'available'; files: ChangedPath[]; lineCounts?: Record<string, { added: number; removed: number }> })
  | (InventoryBase & { state: 'unavailable'; reason: string });

type ArtifactLocator = Pick<RepositoryComparisonInput, 'owner' | 'name' | 'artifactKey'>;
/** Returns the local Git directory of a repository, or undefined when no data root is set or the directory is missing. */
export function localGitPath(gitRoot: string | undefined, repository: ArtifactLocator) {
  const path = gitRoot && localRepositoryPath(gitRoot, repository);
  return path && existsSync(path) ? path : undefined;
}

export function localRepositoryPath(gitRoot: string, repository: ArtifactLocator) {
  if (repository.artifactKey !== undefined) {
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(repository.artifactKey)) throw new Error('Invalid repository storage address');
    if (!isRepositoryNamePair(repository.owner,repository.name)) throw new Error('Invalid repository storage address');
    return join(gitRoot, '.public-imports', repository.artifactKey, repository.owner, repository.name + '.git');
  }
  return join(gitRoot, repository.owner, `${repository.name}.git`);
}

export async function readMergeInventory(
  gitRoot: string | undefined,
  repository: RepositoryComparisonInput,
  merge: MergeRecord,
): Promise<MergeInventory> {
  const base: InventoryBase = {
    repository: repositoryId(repository),
    merge: merge.number,
    comparison: { before: merge.before, landed: merge.landed },
  };
  const path = localGitPath(gitRoot, repository);

  if (!path) {
    return { ...base, state: 'unavailable', reason: `No local Git data is available for ${base.repository}.` };
  }

  try {
    const { files } = await inspectLandedChanges(path, merge.before, merge.landed);
    // Line counts need file contents, which a partial clone may not hold yet; the inventory stands without them.
    const lineCounts = await countLandedLinesByPath(path, merge.before, merge.landed).catch(() => undefined);
    return { ...base, state: 'available', files, ...(lineCounts ? { lineCounts } : {}) };
  } catch {
    return {
      ...base,
      state: 'unavailable',
      reason: 'The pinned revisions could not be read from the local Git data.',
    };
  }
}
