import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { inspectLandedChanges, type ChangedPath } from '../git/landed-changes.ts';
import { repositoryId, type MergeRecord, type RepositoryRecord } from './catalog.ts';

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
  | (InventoryBase & { state: 'available'; files: ChangedPath[] })
  | (InventoryBase & { state: 'unavailable'; reason: string });

/** Local Git data for `owner/name` lives at `<gitRoot>/<owner>/<name>.git`. */
export function localRepositoryPath(gitRoot: string, repository: Pick<RepositoryRecord, 'owner' | 'name'>) {
  return join(gitRoot, repository.owner, `${repository.name}.git`);
}

export async function readMergeInventory(
  gitRoot: string | undefined,
  repository: RepositoryRecord,
  merge: MergeRecord,
): Promise<MergeInventory> {
  const base: InventoryBase = {
    repository: repositoryId(repository),
    merge: merge.number,
    comparison: { before: merge.before, landed: merge.landed },
  };
  const path = gitRoot && localRepositoryPath(gitRoot, repository);

  if (!path || !existsSync(path)) {
    return { ...base, state: 'unavailable', reason: `No local Git data is available for ${base.repository}.` };
  }

  try {
    const { files } = await inspectLandedChanges(path, merge.before, merge.landed);
    return { ...base, state: 'available', files };
  } catch {
    return {
      ...base,
      state: 'unavailable',
      reason: 'The pinned revisions could not be read from the local Git data.',
    };
  }
}
