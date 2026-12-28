import { type MergeRecord, type RepositoryRecord, type RepositorySummaryRecord, type RepositoryComparisonInput, type RepositoryMergeSelection, repositoryId } from '../repositories/index.ts';
import { localGitPath } from './inventory.ts';

export { localGitPath };

/** Shown when a merge has no more specific import reason. */
export const defaultUnavailableReason = 'This merged PR has not finished importing.';

/** A merge can be analysed once it is fully or partly imported; records without a status are ready. */
export const isUsable = (merge: MergeRecord) => !merge.status || merge.status === 'ready' || merge.status === 'partial';


/** The standard response body for a merge that cannot be analysed yet. */
export const unavailableMerge = (repository: RepositoryComparisonInput, merge: MergeRecord) => ({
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

/** Exact comparison read without pretending its repository header is a full catalogue. */
export type MergeSelectionResolution =
  | { state:'not-found' }
  | { state:'unavailable'; repository:RepositorySummaryRecord; merge:MergeRecord; body:ReturnType<typeof unavailableMerge> }
  | { state:'ready'; repository:RepositorySummaryRecord; merge:MergeRecord };
export function resolveMergeSelection(
  find:(owner:string,name:string,number:number)=>RepositoryMergeSelection|undefined,
  params:{owner:string;name:string;number:string},
):MergeSelectionResolution {
  if(!/^[1-9]\d*$/.test(params.number))return {state:'not-found'};
  const number=Number(params.number);
  if(!Number.isSafeInteger(number))return {state:'not-found'};
  const selected=find(params.owner,params.name,number);
  if(!selected)return {state:'not-found'};
  const {repository,merge}=selected;
  if(!isUsable(merge))return {state:'unavailable',repository,merge,body:unavailableMerge(repository,merge)};
  return {state:'ready',repository,merge};
}
