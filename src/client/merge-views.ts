// Views of merged pull requests kept for the session: one request per merge, shared between callers, with the
// finished views remembered so reopening a merge makes no request. A view whose summary is still being written
// is not remembered; it is asked for again.
import type { MergeView } from '../server/views/index.ts';
import type { MergeInventory } from '../server/merges/inventory.ts';

export type { MergeView };
export type MergeViewBody = MergeView | Extract<MergeInventory, { state: 'unavailable' }>;

export const prefetchDelayMs = 300;

const finished = new Map<string, MergeViewBody>();
const running = new Map<string, Promise<MergeViewBody>>();
let prefetching: Promise<unknown> | undefined;

export const viewKey = (repository: { id: string }, merge: number) => `${repository.id}#${merge}`;

/** True when nothing in the view is still being prepared. */
export const isFinished = (view: MergeViewBody) =>
  view.state === 'unavailable' || (view.summary.state !== 'pending' && (view.overview as { state?: string }).state !== 'indexing');

export const cachedView = (repository: { id: string }, merge: number) => finished.get(viewKey(repository, merge));

class ViewHttpError extends Error {
  readonly status: number;

  constructor(status: number) {
    super(`Request failed with ${status}`);
    this.status = status;
  }
}

export const canRetryView = (error: unknown) =>
  error instanceof TypeError || (error instanceof ViewHttpError && (error.status === 408 || error.status >= 500));

async function fetchView(url: string, key: string, fresh: boolean): Promise<MergeViewBody> {
  const response = await fetch(url, fresh ? { cache: 'reload' } : undefined);
  if (!response.ok) throw new ViewHttpError(response.status);
  const view = (await response.json()) as MergeViewBody;
  // A prefetch can race a newly queued import. A retry after its revisions land must not
  // reuse the earlier "unavailable" response for the rest of the browser session.
  if (view.state !== 'unavailable' && isFinished(view)) finished.set(key, view);
  else finished.delete(key);
  return view;
}

/** Reads the view of a merge, joining a request already running for it. `fresh` bypasses the browser's copy too. */
export function loadView(repository: { id: string; owner: string; name: string }, merge: number, { fresh = false } = {}): Promise<MergeViewBody> {
  const key = viewKey(repository, merge);
  const known = fresh ? undefined : finished.get(key);
  if (known) return Promise.resolve(known);
  const joined = running.get(key);
  if (joined) return joined;
  const url = `/api/repositories/${encodeURIComponent(repository.owner)}/${encodeURIComponent(repository.name)}/merges/${merge}/view`;
  const work = fetchView(url, key, fresh).finally(() => running.delete(key));
  running.set(key, work);
  return work;
}

/** Asks for a view ahead of an open, so the server starts its summary. One request at a time; failures are ignored. */
export function prefetchView(repository: { id: string; owner: string; name: string }, merge: number): void {
  if (prefetching || finished.has(viewKey(repository, merge))) return;
  prefetching = loadView(repository, merge)
    .catch(() => undefined)
    .finally(() => {
      prefetching = undefined;
    });
}

/** Forgets every remembered view; used by tests of the module. */
export const clearViews = () => finished.clear();
