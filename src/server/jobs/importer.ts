import { prepareRepository } from '../git/index.ts';
import { localRepositoryPath } from '../merges/index.ts';
import { type GithubClient, GithubError, ImportFailure, type ImportStatus, resolveLanding } from '../repositories/index.ts';
import { isStoreBusy, releaseLockedJob, type ImportCursor, type ImportJob, type Store } from '../store/index.ts';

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
  /** Imports run at the same time. */
  concurrency?: number;
  /** Most imports one visitor may have running at once; 0 means no limit. */
  perVisitor?: number;
  /** Time limits for one import job and for one merge inside it, in milliseconds; 0 means no limit. */
  budget?: ImportBudget;
}

export interface ImportBudget {
  repositoryMs?: number;
  mergeMs?: number;
}

class MergeTimeout extends Error {}

/** Resolves with the work, or rejects with `MergeTimeout` once the time limit passes. */
function within<T>(work: Promise<T>, ms: number): Promise<T> {
  if (!ms) return work;
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new MergeTimeout()), ms);
  });
  return Promise.race([work, timeout]).finally(() => clearTimeout(timer));
}

const seconds = (ms: number) => `${Math.round(ms / 100) / 10} seconds`;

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
  concurrency = 1,
  perVisitor = 0,
  budget = {},
}: ImporterOptions): Importer {
  const { repositoryMs = 0, mergeMs = 0 } = budget;
  const backoffAt = (job: ImportJob) => now() + retryDelayMs * 2 ** (job.attempt - 1);

  async function importJob(claimed: ImportJob): Promise<'retry' | 'lost' | { outcome: 'finished'; cursor: ImportCursor; stopped?: string } | { outcome: 'rate-limited'; retryAfterMs: number; reason: string }> {
    let job = claimed;
    const { owner, name, repositoryId } = job;
    const startedAt = performance.now();
    if (!job.branch) {
      // Queued while the GitHub API budget was spent, before the repository's default branch was known.
      const identity = await github.repository(owner, name);
      store.setDefaultBranch(job, identity.defaultBranch);
      job = { ...job, branch: identity.defaultBranch };
    }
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
    if (!store.writeImport(job, () => {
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
    })) return 'lost';

    let retryable = 0;
    for (const [index, listed] of pending.entries()) {
      const { number } = listed;
      if (index > 0 && repositoryMs && performance.now() - startedAt >= repositoryMs) {
        // The rest stay queued; the next import of this repository continues with them.
        const stopped = `The import reached its time limit of ${seconds(repositoryMs)}; ${pending.length - index} merged PRs are left to import.`;
        if (!store.writeImport(job, () => {
          for (const waiting of pending.slice(index)) {
            store.saveMerge(repositoryId, {
              number: waiting.number,
              url: `https://github.com/${owner}/${name}/pull/${waiting.number}`,
              before: '',
              landed: '',
              mergedAt: waiting.mergedAt,
              ...details(waiting),
              status: 'queued',
              reason: stopped,
            });
          }
        })) return 'lost';
        return { outcome: 'finished', cursor: advanceCursor(cursor, pulls, older ? 'older' : 'refresh', job.limit), stopped };
      }
      const merge = { number, url: `https://github.com/${owner}/${name}/pull/${number}`, before: '', landed: '', mergedAt: listed.mergedAt, ...details(listed) };
      if (!store.writeImport(job, () => store.saveMerge(repositoryId, { ...merge, status: 'importing' }))) return 'lost';
      try {
        const landing = await within(resolveLanding({ github, owner, name, gitPath, remote }, listed), mergeMs);
        const published = store.publishImportedMerge(job, { ...merge, ...landing }, now());
        if (!published) return 'lost';
        if (published.created) onIndexQueued?.();
      } catch (error) {
        if (isStoreBusy(error)) throw error;
        if (error instanceof GithubError && error.status === 429) {
          const retryAfterMs = resetMs(error.resetAt) ?? backoffAt(job);
          const reason = `${error.message} Retrying after ${resetTime(retryAfterMs)}.`;
          if (!store.writeImport(job, () => {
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
          })) return 'lost';
          return { outcome: 'rate-limited', retryAfterMs, reason };
        }
        const failure =
          error instanceof MergeTimeout
            ? { reason: `Importing this merged PR took longer than its limit of ${seconds(mergeMs)}.`, retryable: false }
            : error instanceof ImportFailure || error instanceof GithubError
              ? { reason: error.message, retryable: error.retryable }
              : { reason: unexpected, retryable: true };
        if (failure.retryable) retryable += 1;
        if (!store.writeImport(job, () => store.saveMerge(repositoryId, { ...merge, status: 'failed', reason: failure.reason }))) return 'lost';
      }
    }
    if (retryable && job.attempt < job.maxAttempts) return 'retry';
    return { outcome: 'finished', cursor: advanceCursor(cursor, pulls, older ? 'older' : 'refresh', job.limit) };
  }

  /** Summarises the stored merges once the job has ended. */
  function finish(job: ImportJob, error?: string, stopped?: string) {
    const merges = [...store.mergeStatuses(job.repositoryId).values()];
    if (stopped && !error) {
      const usable = merges.filter((status) => done(status)).length;
      store.setRepositoryStatus(job.repositoryId, usable ? 'partial' : 'failed', stopped);
      return;
    }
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

  const retry = (job: ImportJob, reason: string, at: number, repositoryReason?: string) => {
    store.writeImport(job, () => {
      store.retryJob(job, reason, at);
      store.setRepositoryStatus(job.repositoryId, 'queued', repositoryReason);
    });
  };

  async function processJob(job: ImportJob) {
    try {
      const outcome = await importJob(job);
      if (typeof outcome === 'object' && outcome.outcome === 'rate-limited') {
        retry(job, outcome.reason, outcome.retryAfterMs, outcome.reason);
      } else if (outcome === 'retry') {
        retry(job, 'Some commits could not be fetched.', backoffAt(job));
      } else if (typeof outcome === 'object') {
        store.writeImport(job, () => {
          store.saveImportCursor(job.repositoryId, job.branch, outcome.cursor);
          store.completeJob(job);
          finish(job, undefined, outcome.stopped);
        });
      }
    } catch (error) {
      if (isStoreBusy(error)) throw error;
      const failure =
        error instanceof GithubError || error instanceof ImportFailure
          ? { reason: error.message, retryable: error.retryable }
          : { reason: unexpected, retryable: true };
      if (error instanceof GithubError && error.status === 429) {
        const retryAfterMs = resetMs(error.resetAt) ?? backoffAt(job);
        const reason = `${error.message} Retrying after ${resetTime(retryAfterMs)}.`;
        retry(job, reason, retryAfterMs, reason);
      } else if (failure.retryable && job.attempt < job.maxAttempts) {
        retry(job, failure.reason, backoffAt(job));
      } else {
        store.writeImport(job, () => {
          store.failJob(job, failure.reason);
          finish(job, failure.reason);
        });
      }
    }
  }

  async function runOnce() {
    if (stopping) return false;
    let job: ImportJob | undefined;
    try {
      job = store.claimJob(now(), leaseMs, { perVisitor });
    } catch (error) {
      if (isStoreBusy(error)) return false;
      throw error;
    }
    if (!job) return false;
    const active = job;
    const heartbeat = setInterval(() => {
      try {
        store.extendLease(active, now(), leaseMs);
      } catch (error) {
        if (!isStoreBusy(error)) console.error('Could not renew the import lease.', error);
      }
    }, Math.max(1, Math.floor(leaseMs / 3)));
    try {
      await processJob(job);
    } catch (error) {
      if (!isStoreBusy(error)) throw error;
      await releaseLockedJob(store, job, now() + retryDelayMs, leaseMs);
    } finally {
      clearInterval(heartbeat);
    }
    return true;
  }

  /** Runs due jobs with up to `concurrency` at a time until none is left. */
  async function drain() {
    const worker = async () => {
      while (!stopping && await runOnce());
    };
    await Promise.all(Array.from({ length: Math.max(1, concurrency) }, worker));
  }

  let running: Promise<void> | undefined;
  let again = false;
  let stopping = false;
  let timer: NodeJS.Timeout | undefined;
  const kick = () => {
    if (stopping) return;
    if (running) {
      again = true;
      return;
    }
    running = (async () => {
      do {
        again = false;
        await drain().catch((error) => {
          if (!isStoreBusy(error)) console.error('Import job failed.', error);
        });
      } while (again && !stopping);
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
      stopping = false;
      timer ??= setInterval(kick, intervalMs);
      timer.unref();
      kick();
    },
    stop: () => {
      stopping = true;
      if (timer) clearInterval(timer);
      timer = undefined;
    },
  };
}
