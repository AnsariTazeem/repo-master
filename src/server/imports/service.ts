import { rm, rmdir } from 'node:fs/promises';
import { dirname } from 'node:path';
import { directoryBytes } from '../git/disk-usage.ts';
import { localRepositoryPath } from '../merges/inventory.ts';
import { findRepository, repositoryId } from '../merges/catalog.ts';
import type { Store } from '../store/store.ts';
import { GithubError, type GithubClient } from './github.ts';
import type { Importer } from './importer.ts';
import { parseBranch, parseRepositoryUrl, RequestError } from './repository-url.ts';

export interface ImportService {
  /** Validates the request, resolves the repository on GitHub, queues the import and returns promptly. */
  submit(input: { url?: unknown; branch?: unknown }): Promise<{ id: string; owner: string; name: string; defaultBranch: string; branch: string; status: string }>;
  /** Queues the next page of older merged pull requests for a repository that was imported before. */
  loadOlder(owner: string, name: string): { id: string; owner: string; name: string; defaultBranch: string; branch: string; status: string };
}

export interface ImportLimits {
  /** Most repositories the server holds; unset or 0 means no cap. */
  maxRepositories?: number;
  /** Lower-case owners whose repositories may be imported; empty allows any public repository. */
  allowedOwners?: string[];
  /** Most bytes of Git data kept under `gitRoot`; unset or 0 means no cap. */
  maxGitBytes?: number;
}

/** Splits a comma-separated owner list into lower-case names. */
export const parseAllowedOwners = (value: string | undefined): string[] =>
  (value ?? '')
    .split(',')
    .map((owner) => owner.trim().toLowerCase())
    .filter(Boolean);

export function createImportService({
  store,
  github,
  importer,
  now = Date.now,
  limits = {},
  gitRoot,
}: {
  store: Store;
  github: GithubClient;
  importer: Importer;
  now?: () => number;
  limits?: ImportLimits;
  /** Directory holding the Git data; required for the Git data cap. */
  gitRoot?: string;
}): ImportService {
  const { maxRepositories = 0, allowedOwners = [], maxGitBytes = 0 } = limits;

  /** Removes least recently used repositories that have no pending job until the Git data fits the cap. */
  const makeRoom = async (target: { owner: string; name: string }) => {
    if (!maxGitBytes || !gitRoot) return;
    let used = await directoryBytes(gitRoot);
    while (used > maxGitBytes) {
      const victim = store.evictionCandidate(target);
      if (!victim) {
        throw new RequestError(
          `This server has used its ${maxGitBytes} byte Git data limit and every other repository is still being processed. Try again later.`,
          507,
        );
      }
      const path = localRepositoryPath(gitRoot, victim);
      const size = await directoryBytes(path);
      store.removeRepository(victim.owner, victim.name);
      await rm(path, { recursive: true, force: true });
      await rmdir(dirname(path)).catch(() => undefined);
      used -= size;
    }
  };
  const checkOwner = (owner: string) => {
    if (allowedOwners.length && !allowedOwners.includes(owner.toLowerCase())) {
      throw new RequestError(`This server only imports repositories owned by ${allowedOwners.join(', ')}.`, 403);
    }
  };
  const unavailable = (error: unknown) => {
    if (error instanceof GithubError) {
      throw new RequestError(error.message, error.status === 404 ? 404 : error.retryable ? 503 : 502);
    }
    throw error;
  };

  const summarize = (repository: NonNullable<ReturnType<typeof findRepository>>) => ({
    id: repositoryId(repository),
    owner: repository.owner,
    name: repository.name,
    defaultBranch: repository.defaultBranch,
    branch: repository.branch ?? repository.defaultBranch,
    status: repository.status === 'active' ? 'ready' : (repository.status ?? 'queued'),
  });

  return {
    loadOlder(owner, name) {
      const repository = findRepository(store, owner, name);
      if (!repository) throw new RequestError('Unknown repository', 404);
      if (repository.olderAvailable) {
        store.enqueueImport(
          { owner, name, defaultBranch: repository.defaultBranch, branch: repository.branch ?? repository.defaultBranch, mode: 'older' },
          now(),
        );
        importer.kick();
      }
      return summarize(findRepository(store, owner, name)!);
    },

    async submit({ url, branch: requested }) {
      const ref = parseRepositoryUrl(url);
      const branch = parseBranch(requested);
      checkOwner(ref.owner);
      const identity = await github.repository(ref.owner, ref.name).catch(unavailable);
      checkOwner(identity.owner);
      if (maxRepositories) {
        const known = store.repositories();
        if (known.length >= maxRepositories && !findRepository(store, identity.owner, identity.name)) {
          throw new RequestError(`This server already holds its limit of ${maxRepositories} repositories. Try again later.`, 507);
        }
      }
      if (branch && !(await github.branchExists(identity.owner, identity.name, branch).catch(unavailable))) {
        throw new RequestError(`The branch ${branch} was not found.`, 404);
      }
      await makeRoom(identity);
      store.enqueueImport({ ...identity, branch }, now());
      const repository = findRepository(store, identity.owner, identity.name)!;
      const summary = summarize(repository);
      importer.kick();
      return summary;
    },
  };
}
