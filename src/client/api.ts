import type { MergeRecord } from '../server/merges/catalog.ts';
import type { FilePatch, PatchHunk, PatchLine } from '../server/git/file-patch.ts';
import type { MergeInventory } from '../server/merges/inventory.ts';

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
