import { prepareRepository } from '../git/fetch.ts';
import { localRepositoryPath } from '../merges/inventory.ts';
import type { ImportStatus } from '../merges/catalog.ts';
import type { ImportCursor, ImportJob, Store } from '../store/store.ts';
import { GithubError, type GithubClient } from './github.ts';
import { ImportFailure, resolveLanding } from './landing.ts';

export interface ImporterOptions {
  store: Store;
  github: GithubClient;
  /** Directory that receives `<owner>/<name>.git` repositories. */
  gitRoot: string;
  remoteUrl?: (owner: string, name: string) => string;
  now?: () => number;
  leaseMs?: number;
  /** Delay before the first retry; it doubles with each attempt. */
  retryDelayMs?: number;
  /** Called after an imported merge is queued for indexing. */
  onIndexQueued?: () => void;
}

export interface Importer {
  /** Runs the next due job; resolves to false when none is due. */
  runOnce(): Promise<boolean>;
  /** Runs due jobs until none is left. */
  drain(): Promise<void>;
  /** Starts a background drain and returns immediately. */
  kick(): void;
  /** Resolves when the background drain is finished. */
  idle(): Promise<void>;
  start(intervalMs: number): void;
  stop(): void;
}

const unexpected = 'The import failed unexpectedly.';
const done = (status: ImportStatus) => status === 'ready' || status === 'partial';

/** Unix epoch milliseconds from a rate-limit reset header value (seconds), or undefined. */
function resetMs(resetAt: number | undefined): number | undefined {
  return resetAt !== undefined && Number.isFinite(resetAt) && resetAt > 0 ? resetAt * 1000 : undefined;
}

/** Number of newer merges one refresh may list. */
const refreshLimit = 100;

const details = (pull: { title?: string; author?: string }) => ({
  ...(pull.title ? { title: pull.title } : {}),
  ...(pull.author ? { author: pull.author } : {}),
});

type MergePoint = { mergedAt: string; number: number };
const later = (a: MergePoint, b: MergePoint) => (a.mergedAt.localeCompare(b.mergedAt) || a.number - b.number) >= 0;

/** Widens the imported window by the pulls just listed; a short page means no older merge is left. */
function advanceCursor(
  cursor: ImportCursor | undefined,
  pulls: readonly MergePoint[],
  mode: 'older' | 'refresh',
  limit: number,
): ImportCursor {
  let { oldest, newest } = cursor ?? {};
  for (const pull of pulls) {
    const point = { mergedAt: pull.mergedAt, number: pull.number };
    if (!newest || later(point, newest)) newest = point;
    if (!oldest || !later(point, oldest)) oldest = point;
  }
  const exhausted = cursor ? cursor.exhausted || (mode === 'older' && pulls.length < limit) : pulls.length < limit;
  return { ...(oldest ? { oldest } : {}), ...(newest ? { newest } : {}), exhausted };
}

const resetTime = (resetAtMs: number) => new Date(resetAtMs).toISOString();

export function createImporter({
  store,
  github,
  gitRoot,
  remoteUrl = (owner, name) => `https://github.com/${owner}/${name}.git`,
  now = Date.now,
  leaseMs = 120_000,
  retryDelayMs = 5_000,
  onIndexQueued,
}: ImporterOptions): Importer {
  const backoffAt = (job: ImportJob) => now() + retryDelayMs * 2 ** (job.attempt - 1);

  async function importJob(job: ImportJob): Promise<'finished' | 'retry' | 'lost' | { outcome: 'rate-limited'; retryAfterMs: number; reason: string }> {
    const { owner, name, repositoryId } = job;
    const gitPath = localRepositoryPath(gitRoot, job);
    const remote = remoteUrl(owner, name);
    await prepareRepository(gitPath, remote);

    const cursor = store.importCursor(repositoryId, job.branch);
    const older = job.mode === 'older' && cursor?.oldest !== undefined && !cursor.exhausted;
    const refreshing = !older && cursor !== undefined;
    const since = store.earliestUnfinished(repositoryId) ?? cursor?.newest?.mergedAt;
    const window = older ? { olderThan: cursor.oldest } : refreshing && since ? { since } : undefined;
    const listLimit = refreshing ? Math.max(job.limit, refreshLimit) : job.limit;
    const pulls = await github.mergedPulls(owner, name, job.branch, listLimit, window);
    const known = store.mergeStatuses(repositoryId);
    const pending = pulls.filter((pull) => !done(known.get(pull.number) ?? 'queued'));
    for (const pull of pending) {
      store.saveMerge(repositoryId, {
        number: pull.number,
        url: `https://github.com/${owner}/${name}/pull/${pull.number}`,
        before: '',
        landed: '',
        mergedAt: pull.mergedAt,
        ...details(pull),
        status: 'queued',
      });
    }

    let retryable = 0;
    for (const [index, listed] of pending.entries()) {
      if (!store.extendLease(job, now(), leaseMs)) return 'lost';
      const { number } = listed;
      const merge = { number, url: `https://github.com/${owner}/${name}/pull/${number}`, before: '', landed: '', mergedAt: listed.mergedAt, ...details(listed) };
      store.saveMerge(repositoryId, { ...merge, status: 'importing' });
      try {
        const landing = await resolveLanding({ github, owner, name, gitPath, remote }, listed);
        store.saveMerge(repositoryId, { ...merge, mergedAt: listed.mergedAt, ...details(listed), ...landing });
        if (store.enqueueIndex(repositoryId, number, now()).created) onIndexQueued?.();
      } catch (error) {
        if (error instanceof GithubError && error.status === 429) {
          const retryAfterMs = resetMs(error.resetAt) ?? backoffAt(job);
          const reason = `${error.message} Retrying after ${resetTime(retryAfterMs)}.`;
          for (const waiting of pending.slice(index)) {
            store.saveMerge(repositoryId, {
              number: waiting.number,
              url: `https://github.com/${owner}/${name}/pull/${waiting.number}`,
              before: '',
              landed: '',
              mergedAt: waiting.mergedAt,
              ...details(waiting),
              status: 'queued',
              reason,
            });
          }
          return { outcome: 'rate-limited', retryAfterMs, reason };
        }
        const failure =
          error instanceof ImportFailure || error instanceof GithubError
            ? { reason: error.message, retryable: error.retryable }
            : { reason: unexpected, retryable: true };
        if (failure.retryable) retryable += 1;
        store.saveMerge(repositoryId, { ...merge, status: 'failed', reason: failure.reason });
      }
    }
    if (retryable && job.attempt < job.maxAttempts) return 'retry';
    store.saveImportCursor(repositoryId, job.branch, advanceCursor(cursor, pulls, older ? 'older' : 'refresh', job.limit));
    return 'finished';
  }

  /** Summarises the stored merges once the job has ended. */
  function finish(job: ImportJob, error?: string) {
    const merges = [...store.mergeStatuses(job.repositoryId).values()];
    const failed = merges.filter((status) => status === 'failed' || status === 'queued' || status === 'importing').length;
    const partial = merges.filter((status) => status === 'partial').length;
    if (error) {
      store.setRepositoryStatus(job.repositoryId, merges.length ? 'partial' : 'failed', error);
    } else if (failed) {
      const usable = merges.length - failed;
      const reason = `${failed} of ${merges.length} merged PRs could not be imported.`;
      store.setRepositoryStatus(job.repositoryId, usable ? 'partial' : 'failed', reason);
    } else if (partial) {
      store.setRepositoryStatus(job.repositoryId, 'partial', `${partial} merged PRs use the submitted patch because their landed range could not be proven.`);
    } else {
      store.setRepositoryStatus(job.repositoryId, 'ready');
    }
  }

  const backoff = backoffAt;

  async function runOnce() {
    const job = store.claimJob(now(), leaseMs);
    if (!job) return false;
    try {
      const outcome = await importJob(job);
      if (typeof outcome === 'object' && outcome.outcome === 'rate-limited') {
        if (store.retryJob(job, outcome.reason, outcome.retryAfterMs)) {
          store.setRepositoryStatus(job.repositoryId, 'queued', outcome.reason);
        }
      } else if (outcome === 'retry') {
        if (store.retryJob(job, 'Some commits could not be fetched.', backoff(job))) {
          store.setRepositoryStatus(job.repositoryId, 'queued');
        }
      } else if (outcome === 'finished' && store.completeJob(job)) {
        finish(job);
      }
    } catch (error) {
      const failure =
        error instanceof GithubError || error instanceof ImportFailure
          ? { reason: error.message, retryable: error.retryable }
          : { reason: unexpected, retryable: true };
      if (error instanceof GithubError && error.status === 429) {
        const retryAfterMs = resetMs(error.resetAt) ?? backoff(job);
        const reason = `${error.message} Retrying after ${resetTime(retryAfterMs)}.`;
        if (store.retryJob(job, reason, retryAfterMs)) store.setRepositoryStatus(job.repositoryId, 'queued', reason);
      } else if (failure.retryable && job.attempt < job.maxAttempts) {
        if (store.retryJob(job, failure.reason, backoff(job))) store.setRepositoryStatus(job.repositoryId, 'queued');
      } else if (store.failJob(job, failure.reason)) {
        finish(job, failure.reason);
      }
    }
    return true;
  }

  async function drain() {
    while (await runOnce());
  }

  let running: Promise<void> | undefined;
  let again = false;
  let timer: NodeJS.Timeout | undefined;
  const kick = () => {
    if (running) {
      again = true;
      return;
    }
    running = (async () => {
      do {
        again = false;
        await drain().catch(() => undefined);
      } while (again);
    })().finally(() => {
      running = undefined;
    });
  };

  return {
    runOnce,
    drain,
    kick,
    idle: async () => {
      while (running) await running;
    },
    start: (intervalMs) => {
      timer ??= setInterval(kick, intervalMs);
      timer.unref();
      kick();
    },
    stop: () => {
      if (timer) clearInterval(timer);
      timer = undefined;
    },
  };
}
