import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash } from 'node:crypto';
import { resolve } from 'node:path';

export interface RepositoryFence {
  readonly repository: string;
  readonly dataKey: string;
  /** Original grant, current membership/job lease; must throw on uncertainty, expiry or replacement. */
  readonly assert: () => void;
  readonly signal?: AbortSignal;
}
const current = new AsyncLocalStorage<Readonly<RepositoryFence>>();
let providerFencesRequired = false;
let configuredGitRoot: string | undefined;
/** Enable only in installed app/worker entrypoints, not standalone development/test callers. */
export function enableRepositoryFences(gitRoot?: string): void {
  providerFencesRequired = true;
  configuredGitRoot = gitRoot ? resolve(gitRoot) : undefined;
}
export const repositoryFenceGitRoot = () => configuredGitRoot;
export function assertRequiredRepositoryFence(strict = false): void {
  if ((strict || providerFencesRequired) && !current.getStore()) throw new Error('Repository operation requires verified access.');
  assertRepositoryFence();
}
export const assertProviderFence = assertRequiredRepositoryFence;

export const currentRepositoryFence = () => current.getStore();
export function assertRepositoryFence(): void {
  const scope = current.getStore();
  scope?.assert();
  if (scope?.signal?.aborted) throw scope.signal.reason ?? new Error('Repository authorization expired.');
}

/** run (never enterWith) isolates concurrent requests and carries the captured grant into awaited/detached work. */
export function withRepositoryFence<T>(scope: RepositoryFence, work: () => T): T {
  if (!/^artifact:[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i.test(scope.dataKey)) throw new Error('Verified repository scope required.');
  scope.assert();
  return current.run(Object.freeze({ ...scope }), () => {
    assertRepositoryFence();
    return work();
  });
}

export function scopedRepositoryKey(repository: string): string {
  assertRequiredRepositoryFence();
  const scope = current.getStore();
  if (!scope) return repository;
  assertRepositoryFence();
  if (repository !== scope.repository && repository !== scope.dataKey)
    throw new Error('Repository operation crossed its original identity.');
  return scope.dataKey;
}

export function outwardRepositoryKey(repository: string): string {
  assertRequiredRepositoryFence();
  const scope = current.getStore();
  if (!scope) return repository;
  assertRepositoryFence();
  if (repository !== scope.dataKey)
    throw new Error('Repository result crossed its original identity.');
  return scope.repository;
}

/** Scope otherwise globally content-addressed caches and vectors to the exact artifact. */
export function scopedContentKey(key: string): string {
  assertRequiredRepositoryFence();
  const scope = current.getStore();
  if (!scope) return key;
  assertRepositoryFence();
  if (key.startsWith('artifact:') || key.startsWith('retained:')) throw new Error('Internal content key is not a public key.');
  const digest = createHash('sha256').update(scope.dataKey).update('\\0').update(key).digest('hex');
  return scope.dataKey + ':' + digest;
}

/** Validate a physical key and return an opaque digest, never an internal artifact identifier. */
export function outwardContentDigest(key: string): string {
  assertRequiredRepositoryFence();
  const scope = current.getStore();
  if (!scope) return key;
  const prefix = scope.dataKey + ':';
  const digest = key.startsWith(prefix) ? key.slice(prefix.length) : '';
  if (!/^[a-f0-9]{64}$/.test(digest)) throw new Error('Derived content crossed its repository identity.');
  return digest;
}

/** Lexical indexed range for scoped retention. Bare legacy keys can never match it. */
export function artifactContentPrefix(key: string): string | undefined {
  const match = /^(artifact:[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}:)[a-f0-9]{64}$/i.exec(key);
  return match?.[1];
}

export { repositoryDataKey } from './data-key.ts';
