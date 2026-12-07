import { existsSync } from 'node:fs';
import { repositoryId, type MergeRecord, type RepositoryRecord } from './catalog.ts';
import { localRepositoryPath } from './inventory.ts';

/** Shown when a merge has no more specific import reason. */
export const defaultUnavailableReason = 'This merged PR has not finished importing.';

/** A merge can be analysed once it is fully or partly imported; records without a status are ready. */
export const isUsable = (merge: MergeRecord) => !merge.status || merge.status === 'ready' || merge.status === 'partial';

/** Returns the local Git directory of a repository, or undefined when no data root is set or the directory is missing. */
export function localGitPath(gitRoot: string | undefined, repository: Pick<RepositoryRecord, 'owner' | 'name'>) {
  const path = gitRoot && localRepositoryPath(gitRoot, repository);
  return path && existsSync(path) ? path : undefined;
}

/** The standard response body for a merge that cannot be analysed yet. */
export const unavailableMerge = (repository: RepositoryRecord, merge: MergeRecord) => ({
  repository: repositoryId(repository),
  merge: merge.number,
  comparison: { before: merge.before, landed: merge.landed },
  state: 'unavailable' as const,
  reason: merge.reason ?? defaultUnavailableReason,
});

export type MergeResolution =
  | { state: 'not-found' }
  | { state: 'unavailable'; repository: RepositoryRecord; merge: MergeRecord; body: ReturnType<typeof unavailableMerge> }
  | { state: 'ready'; repository: RepositoryRecord; merge: MergeRecord };

/** Finds a merge from route parameters and decides whether it can be analysed. */
export function resolveMerge(
  find: (owner: string, name: string) => RepositoryRecord | undefined,
  params: { owner: string; name: string; number: string },
): MergeResolution {
  const repository = find(params.owner, params.name);
  const merge = /^[1-9]\d*$/.test(params.number)
    ? repository?.merges.find((candidate) => candidate.number === Number(params.number))
    : undefined;
  if (!repository || !merge) return { state: 'not-found' };
  if (!isUsable(merge)) return { state: 'unavailable', repository, merge, body: unavailableMerge(repository, merge) };
  return { state: 'ready', repository, merge };
}
