// Views of merged pull requests kept for the session: one request per merge, shared between callers, with the
// finished views remembered so reopening a merge makes no request. A view whose summary is still being written
// is not remembered; it is asked for again.
import type { MergeView } from '../server/views/index.ts';
import type { MergeInventory } from '../server/merges/inventory.ts';
import { assertRepositoryAccess, captureRepositoryAccess, checkRepositoryResponse, repositoryAccessCurrent, subscribeRepositoryAccessLoss, type ScopedRepository, type AccessCapture } from './repository-access.ts';

export type { MergeView };
export type MergeViewBody = MergeView | Extract<MergeInventory, { state: 'unavailable' }>;

export const prefetchDelayMs = 300;

const finished = new Map<string, MergeViewBody>();
const running = new Map<string, {promise:Promise<MergeViewBody>;controller:AbortController}>();
let prefetching: Promise<unknown> | undefined;

export const viewKey = (repository: { id: string;accessScope?:string }, merge: number) => repository.accessScope ? `${repository.id}#${repository.accessScope}#${merge}` : `${repository.id}#${merge}`;

subscribeRepositoryAccessLoss((id,scope)=>{
  for(const key of finished.keys())if(key.toLowerCase().startsWith(id+'#')&&(!scope||key.includes('#'+scope+'#')))finished.delete(key);
  for(const [key,work] of running)if(key.toLowerCase().startsWith(id+'#')&&(!scope||key.includes('#'+scope+'#'))){work.controller.abort();running.delete(key);}
});

/** True when nothing in the view is still being prepared. */
export const isFinished = (view: MergeViewBody) =>
  view.state === 'unavailable' || (view.summary.state !== 'pending' && (view.overview as { state?: string }).state !== 'indexing');

export const cachedView = (repository: ScopedRepository, merge: number) => repositoryAccessCurrent(repository) ? finished.get(viewKey(repository, merge)) : undefined;

class ViewHttpError extends Error {
  readonly status: number;

  constructor(status: number) {
    super(`Request failed with ${status}`);
    this.status = status;
  }
}

export const canRetryView = (error: unknown) =>
  error instanceof TypeError || (error instanceof ViewHttpError && (error.status === 408 || error.status >= 500));

async function fetchView(url: string, key: string, fresh: boolean, held:AccessCapture, signal:AbortSignal): Promise<MergeViewBody> {
  const response = await fetch(url, { signal, ...(held.scope ? {cache:'no-store' as const} : fresh ? { cache: 'reload' as const } : {}) });
  checkRepositoryResponse(held,response);
  if (!response.ok) throw new ViewHttpError(response.status);
  const view = (await response.json()) as MergeViewBody;
  assertRepositoryAccess(held);
  if(signal.aborted)throw signal.reason;
  // A prefetch can race a newly queued import. A retry after its revisions land must not
  // reuse the earlier "unavailable" response for the rest of the browser session.
  if (view.state !== 'unavailable' && isFinished(view)) finished.set(key, view);
  else finished.delete(key);
  return view;
}

/** Reads the view of a merge, joining a request already running for it. `fresh` bypasses the browser's copy too. */
export function loadView(repository: { id: string; owner: string; name: string; accessScope?: string }, merge: number, { fresh = false } = {}): Promise<MergeViewBody> {
  let held:AccessCapture;
  try{held=captureRepositoryAccess(repository.id,repository.accessScope);}catch(error){return Promise.reject(error);}
  const key = viewKey(repository, merge);
  const known = fresh ? undefined : finished.get(key);
  if (known) return Promise.resolve(known);
  const joined = running.get(key);
  if (joined) return joined.promise;
  const url = `/api/repositories/${encodeURIComponent(repository.owner)}/${encodeURIComponent(repository.name)}/merges/${merge}/view`;
  const controller=new AbortController();
  const promise=fetchView(url,key,fresh,held,controller.signal).finally(()=>{if(running.get(key)?.promise===promise)running.delete(key);});
  running.set(key,{promise,controller});
  return promise;
}

/** Asks for a view ahead of an open, so the server starts its summary. One request at a time; failures are ignored. */
export function prefetchView(repository: { id: string; owner: string; name: string; accessScope?: string }, merge: number): void {
  if (prefetching || finished.has(viewKey(repository, merge))) return;
  prefetching = loadView(repository, merge)
    .catch(() => undefined)
    .finally(() => {
      prefetching = undefined;
    });
}

/** Forgets every remembered view; used by tests of the module. */
export const clearViews = () => { finished.clear(); for(const work of running.values())work.controller.abort(); running.clear(); };
