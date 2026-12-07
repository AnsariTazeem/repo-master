import type { MergeRecord } from '../server/merges/catalog.ts';
import type { FilePatch, PatchHunk, PatchLine } from '../server/git/file-patch.ts';
import type { CoverageLimit, ImpactDependent, ImpactFinding, ImpactNodeRef, ImpactReport, ImpactResult, ImpactStep } from '../server/impact/report.ts';
import type { MergeInventory } from '../server/merges/inventory.ts';
import { isIndexingState, type IndexingState } from './indexing.ts';
import type { OverviewReport, OverviewResult, OverviewSymbol } from '../server/overview/report.ts';

export type { ImpactReport, ImpactResult, ImpactFinding, ImpactDependent, ImpactStep, ImpactNodeRef, CoverageLimit };
import type { ChatAnswer, Citation } from '../server/chat/answer.ts';
export type { ChatAnswer, Citation };
export type { OverviewReport, OverviewResult, OverviewSymbol };
export type { IndexingState };
export type { FilePatch, MergeInventory, MergeRecord, PatchHunk, PatchLine };

export type FilePatchResponse = FilePatch & { path: string };

export interface RepositorySummary {
  id: string;
  owner: string;
  name: string;
  defaultBranch: string;
  status: 'queued' | 'importing' | 'ready' | 'partial' | 'failed';
  failureReason?: string;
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

export const listMerges = (repository: RepositorySummary, signal: AbortSignal) =>
  getJson<{ merges: MergeRecord[] }>(`${repositoryPath(repository)}/merges`, signal).then((body) => body.merges);

export const readInventory = (repository: RepositorySummary, merge: number, signal: AbortSignal) =>
  getJson<MergeInventory>(`${repositoryPath(repository)}/merges/${merge}/inventory`, signal);

export const readOverview = (repository: RepositorySummary, merge: number, signal: AbortSignal) =>
  getJson<OverviewResult | IndexingState>(`${repositoryPath(repository)}/merges/${merge}/overview`, signal);

export async function addRepository(url: string, branch: string): Promise<RepositorySummary> {
  const response = await fetch('/api/repositories', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ url, ...(branch ? { branch } : {}) }),
  });
  const body = (await response.json().catch(() => ({}))) as { error?: string; repository?: RepositorySummary };
  if (!response.ok || !body.repository) throw new Error(body.error ?? `The repository could not be added (${response.status}).`);
  return body.repository;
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
  if (!response.ok || !body.id) throw new Error(body.error ?? `The question could not be answered (${response.status}).`);
  return body as ChatReply;
}
