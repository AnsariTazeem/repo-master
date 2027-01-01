import type { MergeRecord } from '../server/repositories/catalog.ts';
import type { FilePatch, PatchHunk, PatchLine } from '../server/merges/file-patch.ts';
import type { CoverageLimit, ImpactDependent, ImpactFinding, ImpactNodeRef, ImpactReport, ImpactResult, ImpactStep } from '../server/analysis/impact/report.ts';
import type { MergeInventory } from '../server/merges/inventory.ts';
import { headRevision } from './explorer-source.ts';
import { repositoryFailureMessage } from './start-failure.ts';
import { failureMessage, RequestFailure } from './limits.ts';
import { isIndexingState, type IndexingState } from './indexing.ts';
import { assertRepositoryAccess, captureRepositoryAccess, checkRepositoryResponse, invalidateRepositoryAccess, hasKnownRepositoryAccess, observeRepositoryAccess, reconcileRepositoryAccess, repositoryIdForPath, RepositoryAccessLost, type AccessReason } from './repository-access.ts';
import type { TreeEntry, TreeLevel } from '../server/git/tree.ts';
import type { PackageMap } from '../server/packages/map.ts';
import type { OverviewReport, OverviewResult, OverviewSymbol } from '../server/analysis/overview/report.ts';

export type { ImpactReport, ImpactResult, ImpactFinding, ImpactDependent, ImpactStep, ImpactNodeRef, CoverageLimit };
import type { ChatAnswer, Citation } from '../server/chat/answer.ts';
export type { ChatAnswer, Citation };
export type { OverviewReport, OverviewResult, OverviewSymbol };
export type { IndexingState };

import type { PullRequestSummary } from '../server/summary/schema.ts';
export type { PullRequestSummary };

/** The written summary of a merge, or the reason the computed overview stands alone. */
export type SummaryResult =
  | { state: 'ready'; summary: PullRequestSummary; model: string; generatedAt: string; cached?: boolean }
  | { state: 'fallback'; reason: 'unavailable' | 'visitor-cap' | 'daily-budget'; message: string };
export type { TreeEntry, TreeLevel };
export type { FilePatch, MergeInventory, MergeRecord, PatchHunk, PatchLine };

export type FilePatchResponse = FilePatch & {
  path: string;
  repository?: string;
  merge?: number;
  comparison?: MergeInventory['comparison'];
};

export interface RepositorySummary {
  id: string;
  owner: string;
  name: string;
  defaultBranch: string;
  /** Explicitly recorded tracked branch, separate from the upstream default. */
  branch?: string;
  /** Opaque cache-only scope; never displayed or accepted as authorization. */
  accessScope?: string;
  accessRemainingMs?: number;
  accessState?: 'needs-verification' | 'needs-reimport';
  status: 'queued' | 'importing' | 'browsable' | 'ready' | 'partial' | 'failed';
  failureReason?: string;
  /** Tip of the tracked branch once fetched; the tree and the map read it. */
  headRevision?: string;
  /** Merged pull requests resolved so far out of those listed, while they load. */
  mergeProgress?: { done: number; total: number };
  /** Place in the import queue while the import waits, starting at 1. */
  queuePosition?: number;
}

async function getJson<T>(path: string, signal: AbortSignal, accessScope?: string): Promise<T> {
  const id = repositoryIdForPath(path);
  const held = id ? captureRepositoryAccess(id,accessScope) : undefined;
  const response = await fetch(path, { signal, ...(held?.scope ? { cache: 'no-store' as const } : {}) });
  if (held) checkRepositoryResponse(held, response);
  if (!response.ok) throw new Error(`Request failed with ${response.status}`);
  const value = await response.json() as T;
  if (held) assertRepositoryAccess(held);
  return value;
}

const repositoryPath = (repository: RepositorySummary) =>
  `/api/repositories/${encodeURIComponent(repository.owner)}/${encodeURIComponent(repository.name)}`;

// On a new browser session the first collection response establishes its cookie.
// Concurrent initial reads/writes must not establish competing sessions. Once one
// succeeds, all later requests run normally. An error releases the next caller.
let collectionReady = false;
let firstCollectionRequest: Promise<void> | undefined;

const collectionPath = '/api/repositories';

function boundedCollectionRead(parent: AbortSignal) {
  const controller = new AbortController();
  const forwardAbort = () => controller.abort(parent.reason);
  if (parent.aborted) forwardAbort();
  else parent.addEventListener('abort', forwardAbort, { once: true });
  const timer = setTimeout(() => controller.abort(), 10_000);
  return {
    signal: controller.signal,
    dispose() {
      clearTimeout(timer);
      parent.removeEventListener('abort', forwardAbort);
    },
  };
}

async function requestCollection<T>(init: RequestInit, parse: (response: Response) => Promise<T>): Promise<T> {
  while (!collectionReady && firstCollectionRequest) await firstCollectionRequest;
  const read = (options: RequestInit) => fetch(collectionPath, options).then(parse);
  if (collectionReady) return read(init);
  // A stalled startup read must not hold a submitted PR indefinitely.
  const bounded = !init.method && init.signal ? boundedCollectionRead(init.signal) : undefined;
  const request = read({ ...init, signal: bounded?.signal ?? init.signal });
  firstCollectionRequest = request.then(() => { collectionReady = true; }, () => {}).finally(() => {
    bounded?.dispose();
    firstCollectionRequest = undefined;
  });
  return request;
}

export interface SavedRepositoryAddress { owner: string; name: string; branch?: string; state: 'needs-reimport' | 'needs-verification' }
export interface RepositoryCollection { repositories: RepositorySummary[]; savedAddresses: SavedRepositoryAddress[] }
export function readCollection(signal: AbortSignal): Promise<RepositoryCollection> {
  const started = performance.now();
  return requestCollection({ signal, cache: 'no-store' }, async (response) => {
    if (!response.ok) throw new Error(`Request failed with ${response.status}`);
    const body = await response.json() as {repositories:RepositorySummary[];savedAddresses?:SavedRepositoryAddress[]};
    if(signal.aborted)throw signal.reason;
    const repositories = body.repositories.filter(repo => (!Array.isArray(body.savedAddresses)||!!repo.accessScope) && observeRepositoryAccess(repo, started));
    if (Array.isArray(body.savedAddresses)) reconcileRepositoryAccess(repositories.map(repo=>repo.id),started);
    return {repositories,savedAddresses:body.savedAddresses??[]};
  });
}
export const listRepositories = async (signal: AbortSignal) => (await readCollection(signal)).repositories;

export async function verifySavedRepository(saved: SavedRepositoryAddress, signal: AbortSignal): Promise<RepositorySummary> {
  const response=await fetch(`/api/repositories/${encodeURIComponent(saved.owner)}/${encodeURIComponent(saved.name)}/access`,{
    method:'POST',signal,cache:'no-store',
  });
  if(!response.ok){
    const body=await response.json().catch(()=>({})) as {error?:string};
    throw new Error(repositoryFailureMessage(response.status,response.headers.get('retry-after'),body.error));
  }
  const id=`${saved.owner}/${saved.name}`.toLowerCase();
  const collection=await readCollection(signal);
  const current=collection.repositories.find(repo=>repo.id.toLowerCase()===id);
  if(!current)throw new Error('Verify that this repository is public to continue.');
  return current;
}

export interface MergePage {
  merges: MergeRecord[];
  nextCursor: string | null;
  olderAvailable: boolean;
}

export const listMergePage = (
  repository: RepositorySummary,
  signal: AbortSignal,
  { cursor, limit, q }: { cursor?: string | null; limit?: number; q?: string } = {},
) => {
  const params = new URLSearchParams();
  params.set('limit', String(limit ?? 50));
  if (cursor) params.set('cursor', cursor);
  if (q?.trim()) params.set('q', q.trim());
  return getJson<MergePage>(`${repositoryPath(repository)}/merges?${params}`, signal, repository.accessScope);
};

/** Read one exact merge. History navigation keeps working with a backend that predates direct PR links. */
export async function findMerge(
  repository: RepositorySummary,
  number: number,
  signal: AbortSignal,
  { direct = false } = {},
): Promise<MergeRecord | undefined> {
  if (!direct) {
    const page = await listMergePage(repository, signal, { q: `#${number}`, limit: 1 });
    return page.merges.find((merge) => merge.number === number);
  }
  const held=captureRepositoryAccess(repository.id,repository.accessScope);
  const response = await fetch(`${repositoryPath(repository)}/merges/${number}`, { signal, ...(held.scope ? {cache:'no-store' as const}: {}) });
  checkRepositoryResponse(held,response);
  if (response.status === 404) return undefined;
  if (!response.ok) throw new Error(`Request failed with ${response.status}`);
  const { merge } = (await response.json()) as { merge: MergeRecord };
  assertRepositoryAccess(held);
  if (merge?.number !== number) throw new Error('The requested pull request could not be verified.');
  return merge;
}

/** The branch head the import fetched, or for older imports the landed commit of the newest recorded merge. */
export const readHeadRevision = async (repository: RepositorySummary, signal: AbortSignal) => {
  const held=captureRepositoryAccess(repository.id,repository.accessScope);
  if(repository.headRevision){assertRepositoryAccess(held);return repository.headRevision;}
  const page=await listMergePage(repository,signal,{limit:5});assertRepositoryAccess(held);return headRevision(page.merges);
};

export const requestOlderMerges = async (repository: RepositorySummary) => {
  const held=captureRepositoryAccess(repository.id,repository.accessScope);
  const response = await fetch(`${repositoryPath(repository)}/merges/older`, { method: 'POST' });
  checkRepositoryResponse(held,response);
  if (!response.ok) throw new Error(`Request failed with ${response.status}`);
};

export const readInventory = (repository: RepositorySummary, merge: number, signal: AbortSignal) =>
  getJson<MergeInventory>(`${repositoryPath(repository)}/merges/${merge}/inventory`, signal, repository.accessScope);

export const readOverview = (repository: RepositorySummary, merge: number, signal: AbortSignal) =>
  getJson<OverviewResult | IndexingState>(`${repositoryPath(repository)}/merges/${merge}/overview`, signal, repository.accessScope);

export const readSummary = (repository: RepositorySummary, merge: number, signal: AbortSignal) =>
  getJson<SummaryResult>(`${repositoryPath(repository)}/merges/${merge}/overview/summary`, signal, repository.accessScope);

export async function regenerateSummary(repository: RepositorySummary, merge: number, signal: AbortSignal): Promise<SummaryResult> {
  const held=captureRepositoryAccess(repository.id,repository.accessScope);
  const response = await fetch(`${repositoryPath(repository)}/merges/${merge}/overview/summary`, { method: 'POST', signal });
  checkRepositoryResponse(held,response);
  if (!response.ok) throw new Error(`Request failed with ${response.status}`);
  const result=await response.json() as SummaryResult;
  assertRepositoryAccess(held);
  return result;
}

export async function addRepository(url: string, branch: string, pullNumber?: number, signal?: AbortSignal, reimport = false): Promise<RepositorySummary> {
  const started=performance.now();
  return requestCollection({
    method: 'POST',
    signal,
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ url, ...(pullNumber !== undefined ? { pullNumber } : branch ? { branch } : {}), ...(reimport ? {reimport:true}: {}) }),
  }, async (response) => {
    const body = (await response.json().catch(() => ({}))) as { error?: string; repository?: RepositorySummary };
    if (!response.ok || !body.repository) {
      throw new Error(
        repositoryFailureMessage(response.status, response.headers.get('retry-after'), body.error),
      );
    }
    if(signal?.aborted) throw signal.reason;
    if(body.repository.accessScope&&!observeRepositoryAccess(body.repository,started))
      return {...body.repository,accessScope:undefined,accessRemainingMs:undefined,accessState:'needs-verification'};
    return body.repository;
  });
}

/** Removes a repository from this visitor's collection; the imported data stays on the server. */
export async function removeRepository(repository: Pick<RepositorySummary, 'owner' | 'name'>): Promise<void> {
  const response = await fetch(`/api/repositories/${encodeURIComponent(repository.owner)}/${encodeURIComponent(repository.name)}`, {
    method: 'DELETE',
  });
  if (!response.ok && response.status !== 404) throw new Error(`The repository could not be removed (${response.status}).`);
  const id=`${repository.owner}/${repository.name}`;
  if(hasKnownRepositoryAccess(id))invalidateRepositoryAccess(id,'reopen');
}

export const readFilePatch = (repository: RepositorySummary, merge: number, path: string, signal: AbortSignal) =>
  getJson<FilePatchResponse>(
    `${repositoryPath(repository)}/merges/${merge}/files?path=${encodeURIComponent(path)}`,
    signal,
    repository.accessScope,
  );

export const readImpact = (repository: RepositorySummary, merge: number, signal: AbortSignal, options: { depth?: number; endpoint?: string } = {}) => {
  const query = new URLSearchParams();
  if (options.depth) query.set('depth', String(options.depth));
  if (options.endpoint) query.set('endpoint', options.endpoint);
  const suffix = query.size ? `?${query}` : '';
  return getJson<ImpactResult | IndexingState>(`${repositoryPath(repository)}/merges/${merge}/impact${suffix}`, signal, repository.accessScope);
};

export interface SourceLines {
  revision: string;
  path: string;
  start: number;
  lines: { number: number; text: string }[];
}

export const readSource = (
  repository: RepositorySummary,
  revision: string,
  path: string,
  range: { start: number; end: number },
  signal: AbortSignal,
) =>
  getJson<SourceLines>(
    `${repositoryPath(repository)}/source?revision=${revision}&path=${encodeURIComponent(path)}&start=${range.start}&end=${range.end}`,
    signal,
    repository.accessScope,
  );

export const readTree = (repository: RepositorySummary, revision: string, path: string, signal: AbortSignal) =>
  getJson<TreeLevel & { repository: string }>(
    `${repositoryPath(repository)}/tree?revision=${revision}${path ? `&path=${encodeURIComponent(path)}` : ''}`,
    signal,
    repository.accessScope,
  );

export type ChatReply = ChatAnswer & { id: string; log: string };

export async function askQuestion(
  repository: RepositorySummary,
  question: string,
  scope: { merge?: number; path?: string },
  signal: AbortSignal,
): Promise<ChatReply | IndexingState> {
  const held=captureRepositoryAccess(repository.id,repository.accessScope);
  const response = await fetch('/api/chat', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ repository: repository.id, question, ...scope }),
    signal,
  });
  checkRepositoryResponse(held,response);
  const body = (await response.json().catch(() => ({}))) as Partial<ChatReply> & { error?: string };
  assertRepositoryAccess(held);
  if (response.ok && isIndexingState(body)) return body;
  if (!response.ok || !body.id) {
    throw new RequestFailure(
      failureMessage(response.status, response.headers.get('retry-after'), body.error, `The question could not be answered (${response.status}).`),
    );
  }
  return body as ChatReply;
}

/** One event of a streamed chat answer. */
export type ChatStreamEvent =
  | { type: 'start' }
  | { type: 'tool'; id: string; label: string }
  | { type: 'delta'; text: string }
  | { type: 'citations'; citations: Citation[] }
  | { type: 'notice'; text: string }
  | { type: 'error'; message: string; access?: AccessReason }
  | { type: 'done'; mode: 'model' | 'evidence' | 'direct' | 'refused'; unverified: string[] };

/** Parses the data lines of a server-sent event stream into events; incomplete trailing text is returned for the next chunk. */
export function parseEventStream(buffer: string): { events: ChatStreamEvent[]; rest: string } {
  const parts = buffer.split('\n\n');
  const rest = parts.pop() ?? '';
  const events: ChatStreamEvent[] = [];
  for (const part of parts) {
    const data = part.split('\n').filter((line) => line.startsWith('data:')).map((line) => line.slice(5).trim()).join('');
    if (!data) continue;
    try {
      events.push(JSON.parse(data) as ChatStreamEvent);
    } catch {
      // A damaged event is skipped; the rest of the stream still applies.
    }
  }
  return { events, rest };
}

export interface ChatRequestBody {
  question: string;
  messages: { role: 'user' | 'assistant'; content: string }[];
  scope: { merge?: number; path?: string };
}

/**
 * Asks a question and reports the answer as it streams in. Returns the indexing state when the merge is still
 * being indexed. A stream that ends without a final event is a failure.
 */
export async function streamChat(
  repository: RepositorySummary,
  request: ChatRequestBody,
  onEvent: (event: ChatStreamEvent) => void,
  signal: AbortSignal,
): Promise<IndexingState | undefined> {
  const held=captureRepositoryAccess(repository.id,repository.accessScope);
  const response = await fetch('/api/chat', {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'text/event-stream' },
    body: JSON.stringify({ repository: repository.id, question: request.question, messages: request.messages, stream: true, ...request.scope }),
    signal,
  });
  checkRepositoryResponse(held,response);
  if (!response.ok || !response.body) {
    const body = (await response.json().catch(() => ({}))) as { error?: string };
    throw new RequestFailure(failureMessage(response.status, response.headers.get('retry-after'), body.error, `The question could not be answered (${response.status}).`));
  }
  if ((response.headers.get('content-type') ?? '').includes('application/json')) {
    const body = await response.json().catch(() => undefined);
    assertRepositoryAccess(held);
    if (isIndexingState(body)) return body;
    throw new RequestFailure('The question could not be answered.');
  }
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  let finished = false;
  const handle = (event: ChatStreamEvent) => {
    // A server-side revocation can precede this browser's clock or next
    // passive collection check. Do not render a terminal error as if the old
    // workspace were still authorized.
    if(event.type==='error'&&(event.access==='verify'||event.access==='reopen')){
      invalidateRepositoryAccess(held.id,event.access,held.scope);
      throw new RepositoryAccessLost();
    }
    assertRepositoryAccess(held);
    if (event.type === 'done' || event.type === 'error') finished = true;
    onEvent(event);
  };
  let drained=false;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) {drained=true;break;}
      assertRepositoryAccess(held);
      buffer += decoder.decode(value, { stream: true });
      const parsed = parseEventStream(buffer);
      buffer = parsed.rest;
      parsed.events.forEach(handle);
    }
    parseEventStream(`${buffer}\n\n`).events.forEach(handle);
    if (!finished) {
      if(held.scope)invalidateRepositoryAccess(held.id,'verify',held.scope);
      throw new RequestFailure('The connection ended before the answer was complete.');
    }
    return undefined;
  } finally {
    if(!drained)void reader.cancel().catch(()=>undefined);
    reader.releaseLock();
  }
}

export const readPackageMap = (repository: RepositorySummary, revision: string, merge: number | undefined, signal: AbortSignal) =>
  getJson<PackageMap & { repository: string }>(`${repositoryPath(repository)}/map?revision=${revision}${merge === undefined ? '' : `&merge=${merge}`}`, signal, repository.accessScope);

export interface PackageFiles {
  package: string;
  files: string[];
  offset: number;
  nextOffset: number | null;
}

export const readPackageFiles = (repository: RepositorySummary, revision: string, packagePath: string, offset: number, signal: AbortSignal) =>
  getJson<PackageFiles>(`${repositoryPath(repository)}/map/files?revision=${revision}&package=${encodeURIComponent(packagePath)}&offset=${offset}`, signal, repository.accessScope);

export const readTreePage = (repository: RepositorySummary, revision: string, path: string, offset: number, signal: AbortSignal) =>
  getJson<TreeLevel & { repository: string }>(
    `${repositoryPath(repository)}/tree?revision=${revision}${path ? `&path=${encodeURIComponent(path)}` : ''}${offset ? `&offset=${offset}` : ''}`,
    signal,
    repository.accessScope,
  );
