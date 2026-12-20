import { rm, rmdir } from 'node:fs/promises';
import { dirname } from 'node:path';
import { localRepositoryPath } from '../merges/index.ts';
import { forgetWorkspaces } from '../packages/index.ts';
import { type GithubClient, GithubError, RequestError, findRepository, parseBranch, parseRepositoryUrl, repositoryId } from '../repositories/index.ts';
import type { Store } from '../store/index.ts';
import type { Importer } from './importer.ts';

export interface ImportService {
  /** Validates the request, resolves the repository on GitHub, queues the import and returns promptly. */
  submit(input: { url?: unknown; branch?: unknown; pullNumber?: unknown }, visitorId?: string): Promise<ImportSummary>;
  /** Queues the next page of older merged pull requests for a repository that was imported before. */
  loadOlder(owner: string, name: string): ImportSummary;
}

export interface ImportSummary {
  id: string;
  owner: string;
  name: string;
  defaultBranch: string;
  branch: string;
  status: string;
  /** Place in the job queue while the import waits, starting at 1. */
  queuePosition?: number;
  /** Why the import waits, for example until the GitHub API budget resets. */
  failureReason?: string;
}

export interface ImportLimits {
  /** Most repositories the server holds; unset or 0 means no cap. */
  maxRepositories?: number;
  /** Lower-case owners whose repositories may be imported; empty allows any public repository. */
  allowedOwners?: string[];
  /** Most bytes of Git data kept under `gitRoot`; unset or 0 means no cap. */
  maxGitBytes?: number;
  /** Most repositories one visitor may hold in their collection; unset or 0 means no cap. */
  maxPerVisitor?: number;
}

export { parseAllowedOwners } from '../config/index.ts';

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
  importer: Pick<Importer, 'kick'>;
  now?: () => number;
  limits?: ImportLimits;
  /** Directory holding the Git data; required for the Git data cap. */
  gitRoot?: string;
}): ImportService {
  const { maxRepositories = 0, allowedOwners = [], maxGitBytes = 0, maxPerVisitor = 0 } = limits;

  /** Removes least recently used repositories that have no pending job until the Git data fits the cap. */
  const makeRoom = async (target: { owner: string; name: string }) => {
    if (!maxGitBytes || !gitRoot) return;
    let used = store.gitBytes() + store.viewCache.bytes();
    while (used > maxGitBytes) {
      const victim = store.evictionCandidate(target);
      if (!victim) {
        throw new RequestError(
          `This server has used its ${maxGitBytes} byte Git data limit and every other repository is still being processed. Try again later.`,
          'storage-full',
        );
      }
      const path = localRepositoryPath(gitRoot, victim);
      store.removeRepository(victim.owner, victim.name);
      forgetWorkspaces(path);
      await rm(path, { recursive: true, force: true });
      await rmdir(dirname(path)).catch(() => undefined);
      used = store.gitBytes() + store.viewCache.bytes();
    }
  };
  const checkOwner = (owner: string) => {
    if (allowedOwners.length && !allowedOwners.includes(owner.toLowerCase())) {
      throw new RequestError(`This server only imports repositories owned by ${allowedOwners.join(', ')}.`, 'forbidden');
    }
  };
  const unavailable = (error: unknown) => {
    if (error instanceof GithubError) {
      throw new RequestError(error.message, error.status === 404 ? 'not-found' : error.retryable ? 'unavailable' : 'bad-gateway');
    }
    throw error;
  };

  const resetTime = () => {
    const resetAt = github.status?.().resetAt;
    return resetAt ? Math.max(now(), resetAt * 1000) : now() + 60_000;
  };
  const queueUntilReset = (ref: { owner: string; name: string }, branch: string | undefined, visitorId: string | undefined) => {
    const known = findRepository(store, ref.owner, ref.name);
    if (!known) {
      if (maxRepositories && store.repositories().length >= maxRepositories) {
        throw new RequestError(`This server already holds its limit of ${maxRepositories} repositories. Try again later.`, 'storage-full');
      }
      if (visitorId && maxPerVisitor && store.members(visitorId).size >= maxPerVisitor) {
        throw new RequestError(`Your collection already holds ${maxPerVisitor} repositories. Remove one to add another.`, 'forbidden');
      }
      const at = resetTime();
      store.enqueueImport(
        {
          owner: ref.owner,
          name: ref.name,
          defaultBranch: '',
          branch,
          visitorId,
          runAfter: at,
          reason: `The GitHub API rate limit was reached. Retrying after ${new Date(at).toISOString()}.`,
        },
        now(),
      );
    }
    if (visitorId) store.add(visitorId, ref.owner, ref.name);
    importer.kick();
    return summarize(findRepository(store, ref.owner, ref.name)!);
  };

  const summarize = (repository: NonNullable<ReturnType<typeof findRepository>>): ImportSummary => {
    const status = repository.status === 'active' ? 'ready' : (repository.status ?? 'queued');
    const position = status === 'queued' ? store.queuePosition(repository.owner, repository.name, now()) : undefined;
    return {
      id: repositoryId(repository),
      owner: repository.owner,
      name: repository.name,
      defaultBranch: repository.defaultBranch,
      branch: repository.branch ?? repository.defaultBranch,
      status,
      ...(position ? { queuePosition: position } : {}),
      ...(status === 'queued' && repository.failureReason ? { failureReason: repository.failureReason } : {}),
    };
  };

  return {
    loadOlder(owner, name) {
      const repository = findRepository(store, owner, name);
      if (!repository) throw new RequestError('Unknown repository', 'not-found');
      if (repository.olderAvailable) {
        store.enqueueImport(
          { owner, name, defaultBranch: repository.defaultBranch, branch: repository.branch ?? repository.defaultBranch, mode: 'older' },
          now(),
        );
        importer.kick();
      }
      return summarize(findRepository(store, owner, name)!);
    },

    async submit({ url, branch: requested, pullNumber }, visitorId) {
      const ref = parseRepositoryUrl(url);
      const branch = parseBranch(requested);
      if (pullNumber !== undefined && (typeof pullNumber !== 'number' || !Number.isSafeInteger(pullNumber) || pullNumber <= 0 || branch)) {
        throw new RequestError('Enter a positive PR number without a separate branch.');
      }
      checkOwner(ref.owner);
      const identity = await github.repository(ref.owner, ref.name).catch((error: unknown) => {
        // When the shared GitHub API budget is spent, the import waits in the queue instead of failing.
        if (error instanceof GithubError && error.status === 429) {
          if (pullNumber !== undefined) throw new RequestError(error.message, 'rate-limited');
          return undefined;
        }
        return unavailable(error);
      });
      if (!identity) return queueUntilReset(ref, branch, visitorId);
      checkOwner(identity.owner);
      if (maxRepositories) {
        const known = store.repositories();
        if (known.length >= maxRepositories && !findRepository(store, identity.owner, identity.name)) {
          throw new RequestError(`This server already holds its limit of ${maxRepositories} repositories. Try again later.`, 'storage-full');
        }
      }
      if (branch && !(await github.branchExists(identity.owner, identity.name, branch).catch(unavailable))) {
        throw new RequestError(`The branch ${branch} was not found.`, 'not-found');
      }
      if (visitorId && maxPerVisitor) {
        const held = store.members(visitorId);
        if (held.size >= maxPerVisitor && !held.has(`${identity.owner}/${identity.name}`)) {
          throw new RequestError(`Your collection already holds ${maxPerVisitor} repositories. Remove one to add another.`, 'forbidden');
        }
      }
      // A repository another visitor already imported is reused instead of imported again.
      const existing = findRepository(store, identity.owner, identity.name);
      if (typeof pullNumber === 'number') {
        const stored = existing?.merges.find((pr) => pr.number === pullNumber);
        if (!stored || (stored.status && !['ready', 'partial'].includes(stored.status))) {
          const detail = await github.pull(identity.owner, identity.name, pullNumber).catch((error: unknown): never => {
            if (error instanceof GithubError) {
              if (error.status === 404) throw new RequestError(`PR #${pullNumber} was not found in this public repository.`, 'not-found');
              if (error.status === 422) throw new RequestError(error.message, 'unprocessable');
              if (error.status === 429) throw new RequestError(error.message, 'rate-limited');
            }
            return unavailable(error);
          });
          const tracked = existing?.branch || existing?.defaultBranch || identity.defaultBranch;
          if (detail.baseBranch && detail.baseBranch !== tracked) {
            throw new RequestError(`PR #${pullNumber} was merged into ${detail.baseBranch}, not the tracked branch ${tracked}.`, 'unprocessable');
          }
          await makeRoom(identity);
          // A targeted job handles just this PR and does not advance the paged history cursor.
          store.enqueueImport({ ...identity, branch: tracked, visitorId, target: {
            number: pullNumber, url: `https://github.com/${identity.owner}/${identity.name}/pull/${pullNumber}`,
            before: '', landed: '', mergedAt: detail.mergedAt, title: detail.title, author: detail.author, status: 'queued',
          } }, now());
          // A fresh collection still gets the ordinary branch map and paginated history in the background.
          if (!existing) store.enqueueImport({ ...identity, branch: tracked, visitorId }, now());
        }
        if (visitorId) store.add(visitorId, identity.owner, identity.name);
        importer.kick();
        return summarize(findRepository(store, identity.owner, identity.name)!);
      }
      const reusable =
        visitorId && existing && existing.status !== 'failed' && (!branch || branch === (existing.branch ?? existing.defaultBranch));
      // A repository whose last import stopped at its time limit continues where it stopped.
      const unfinished = existing?.merges.some((merge) => merge.status === 'queued') ?? false;
      if (!reusable || unfinished) {
        if (!reusable) await makeRoom(identity);
        store.enqueueImport({ ...identity, branch, visitorId }, now());
      }
      if (visitorId) store.add(visitorId, identity.owner, identity.name);
      const repository = findRepository(store, identity.owner, identity.name)!;
      const summary = summarize(repository);
      importer.kick();
      return summary;
    },
  };
}
