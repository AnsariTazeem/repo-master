import type { MergeRecord } from '../server/repositories/catalog.ts';
import type { FilePatch, PatchHunk, PatchLine } from '../server/merges/file-patch.ts';
import type { CoverageLimit, ImpactDependent, ImpactFinding, ImpactNodeRef, ImpactReport, ImpactResult, ImpactStep } from '../server/analysis/impact/report.ts';
import type { MergeInventory } from '../server/merges/inventory.ts';
import { headRevision } from './explorer-source.ts';
import { failureMessage, RequestFailure } from './limits.ts';
import { isIndexingState, type IndexingState } from './indexing.ts';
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

export type FilePatchResponse = FilePatch & { path: string };

export interface RepositorySummary {
  id: string;
  owner: string;
  name: string;
  defaultBranch: string;
  status: 'queued' | 'importing' | 'browsable' | 'ready' | 'partial' | 'failed';
  failureReason?: string;
  /** Tip of the tracked branch once fetched; the tree and the map read it. */
  headRevision?: string;
  /** Merged pull requests resolved so far out of those listed, while they load. */
  mergeProgress?: { done: number; total: number };
  /** Place in the import queue while the import waits, starting at 1. */
  queuePosition?: number;
}

async function getJson<T>(path: string, signal: AbortSignal): Promise<T> {
  const response = await fetch(path, { signal });
  if (!response.ok) throw new Error(`Request failed with ${response.status}`);
  return response.json() as Promise<T>;
}

const repositoryPath = (repository: RepositorySummary) =>
  `/api/repositories/${encodeURIComponent(repository.owner)}/${encodeURIComponent(repository.name)}`;

export const listRepositories = (signal: AbortSignal) =>
  getJson<{ repositories: RepositorySummary[] }>('/api/repositories', signal).then((body) => body.repositories);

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
  return getJson<MergePage>(`${repositoryPath(repository)}/merges?${params}`, signal);
};

/** The recorded merge with exactly this PR number, if any. */
export const findMerge = (repository: RepositorySummary, number: number, signal: AbortSignal) =>
  listMergePage(repository, signal, { q: `#${number}`, limit: 1 }).then((page) => page.merges.find((merge) => merge.number === number));

/** The branch head the import fetched, or for older imports the landed commit of the newest recorded merge. */
export const readHeadRevision = (repository: RepositorySummary, signal: AbortSignal) =>
  repository.headRevision
    ? Promise.resolve(repository.headRevision)
    : listMergePage(repository, signal, { limit: 5 }).then((page) => headRevision(page.merges));

export const requestOlderMerges = async (repository: RepositorySummary) => {
  const response = await fetch(`${repositoryPath(repository)}/merges/older`, { method: 'POST' });
  if (!response.ok) throw new Error(`Request failed with ${response.status}`);
};

export const readInventory = (repository: RepositorySummary, merge: number, signal: AbortSignal) =>
  getJson<MergeInventory>(`${repositoryPath(repository)}/merges/${merge}/inventory`, signal);

export const readOverview = (repository: RepositorySummary, merge: number, signal: AbortSignal) =>
  getJson<OverviewResult | IndexingState>(`${repositoryPath(repository)}/merges/${merge}/overview`, signal);

export const readSummary = (repository: RepositorySummary, merge: number, signal: AbortSignal) =>
  getJson<SummaryResult>(`${repositoryPath(repository)}/merges/${merge}/overview/summary`, signal);

export async function regenerateSummary(repository: RepositorySummary, merge: number, signal: AbortSignal): Promise<SummaryResult> {
  const response = await fetch(`${repositoryPath(repository)}/merges/${merge}/overview/summary`, { method: 'POST', signal });
  if (!response.ok) throw new Error(`Request failed with ${response.status}`);
  return response.json() as Promise<SummaryResult>;
}

export async function addRepository(url: string, branch: string): Promise<RepositorySummary> {
  const response = await fetch('/api/repositories', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ url, ...(branch ? { branch } : {}) }),
  });
  const body = (await response.json().catch(() => ({}))) as { error?: string; repository?: RepositorySummary };
  if (!response.ok || !body.repository) {
    throw new Error(
      failureMessage(response.status, response.headers.get('retry-after'), body.error, `The repository could not be added (${response.status}).`),
    );
  }
  return body.repository;
}

/** Removes a repository from this visitor's collection; the imported data stays on the server. */
export async function removeRepository(repository: Pick<RepositorySummary, 'owner' | 'name'>): Promise<void> {
  const response = await fetch(`/api/repositories/${encodeURIComponent(repository.owner)}/${encodeURIComponent(repository.name)}`, {
    method: 'DELETE',
  });
  if (!response.ok && response.status !== 404) throw new Error(`The repository could not be removed (${response.status}).`);
}

export const readFilePatch = (repository: RepositorySummary, merge: number, path: string, signal: AbortSignal) =>
  getJson<FilePatchResponse>(
    `${repositoryPath(repository)}/merges/${merge}/files?path=${encodeURIComponent(path)}`,
    signal,
  );

export const readImpact = (repository: RepositorySummary, merge: number, signal: AbortSignal, options: { depth?: number; endpoint?: string } = {}) => {
  const query = new URLSearchParams();
  if (options.depth) query.set('depth', String(options.depth));
  if (options.endpoint) query.set('endpoint', options.endpoint);
  const suffix = query.size ? `?${query}` : '';
  return getJson<ImpactResult | IndexingState>(`${repositoryPath(repository)}/merges/${merge}/impact${suffix}`, signal);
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
  );

export const readTree = (repository: RepositorySummary, revision: string, path: string, signal: AbortSignal) =>
  getJson<TreeLevel & { repository: string }>(
    `${repositoryPath(repository)}/tree?revision=${revision}${path ? `&path=${encodeURIComponent(path)}` : ''}`,
    signal,
  );

export type ChatReply = ChatAnswer & { id: string; log: string };

export async function askQuestion(
  repository: RepositorySummary,
  question: string,
  scope: { merge?: number; path?: string },
  signal: AbortSignal,
): Promise<ChatReply | IndexingState> {
  const response = await fetch('/api/chat', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ repository: repository.id, question, ...scope }),
    signal,
  });
  const body = (await response.json().catch(() => ({}))) as Partial<ChatReply> & { error?: string };
  if (response.ok && isIndexingState(body)) return body;
  if (!response.ok || !body.id) {
    throw new RequestFailure(
      failureMessage(response.status, response.headers.get('retry-after'), body.error, `The question could not be answered (${response.status}).`),
    );
  }
  return body as ChatReply;
}

export const readPackageMap = (repository: RepositorySummary, revision: string, merge: number | undefined, signal: AbortSignal) =>
  getJson<PackageMap & { repository: string }>(`${repositoryPath(repository)}/map?revision=${revision}${merge === undefined ? '' : `&merge=${merge}`}`, signal);

export interface PackageFiles {
  package: string;
  files: string[];
  offset: number;
  nextOffset: number | null;
}

export const readPackageFiles = (repository: RepositorySummary, revision: string, packagePath: string, offset: number, signal: AbortSignal) =>
  getJson<PackageFiles>(`${repositoryPath(repository)}/map/files?revision=${revision}&package=${encodeURIComponent(packagePath)}&offset=${offset}`, signal);

export const readTreePage = (repository: RepositorySummary, revision: string, path: string, offset: number, signal: AbortSignal) =>
  getJson<TreeLevel & { repository: string }>(
    `${repositoryPath(repository)}/tree?revision=${revision}${path ? `&path=${encodeURIComponent(path)}` : ''}${offset ? `&offset=${offset}` : ''}`,
    signal,
  );
