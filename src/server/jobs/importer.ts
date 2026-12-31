import { assertStorageCapacity, StorageCapacityError, storageMetadataBytes, storageMetadataInodes, storageGitReservationBytes, storageGitReservationInodes } from '../capacity/index.ts';
import { assertRepositoryFence, currentRepositoryFence } from '../access/index.ts';
import { handleWorkerAccessError, isWorkerStorageCapacityError, withJobRepositoryFence, WorkerAccessLost, WorkerAccessPending } from './job-fence.ts';
import type { RepositoryProofChecker } from './repository-visibility.ts';
import { publicImportProof } from './public-import-proof.ts';
import { directoryBytes, fetchBranchHead, prepareRepository } from '../git/index.ts';
import { localRepositoryPath } from '../merges/index.ts';
import { type GithubClient, GithubError, ImportFailure, type ImportStatus, type PinRequest, pinBatch, resolveLanding } from '../repositories/index.ts';
import { isStoreBusy, releaseLockedJob, type ImportCursor, type ImportJob, type Store } from '../store/index.ts';

export interface ImporterOptions {
  store: Store;
  proof?: RepositoryProofChecker;
  github: GithubClient;
  /** Anonymous transport for newly provenance-bound imports; never falls back to the legacy client. */
  publicGithub?: GithubClient;
  /** Directory that receives `<owner>/<name>.git` repositories. */
  gitRoot: string;
  remoteUrl?: (owner: string, name: string) => string;
  now?: () => number;
  leaseMs?: number;
  /** Delay before the first retry; it doubles with each attempt. */
  retryDelayMs?: number;
  /** Most merged pull requests resolved at the same time. */
  mergeConcurrency?: number;
  /** Most merged pull requests whose commits are fetched with one `git fetch`. */
  fetchBatch?: number;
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
function within<T>(work: Promise<T>, ms: number, onTimeout: () => void): Promise<T> {
  if (!ms) return work;
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      onTimeout();
      reject(new MergeTimeout());
    }, ms);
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

/** Merges requested by the first listing page. */
const firstPageSize = 10;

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
  proof,
  github: legacyGithub,
  publicGithub,
  gitRoot,
  remoteUrl = (owner, name) => `https://github.com/${owner}/${name}.git`,
  now = Date.now,
  leaseMs = 120_000,
  retryDelayMs = 5_000,
  mergeConcurrency = 4,
  fetchBatch = 10,
  onIndexQueued,
  concurrency = 1,
  perVisitor = 0,
  budget = {},
}: ImporterOptions): Importer {
  const { repositoryMs = 0, mergeMs = 0 } = budget;
  /** Work that was aborted at its time limit and has not ended yet. */
  const abandoned = new Set<Promise<unknown>>();
  const settleAbandoned = async () => {
    while (abandoned.size) await Promise.allSettled([...abandoned]);
  };
  const backoffAt = (job: ImportJob) => now() + retryDelayMs * 2 ** (job.attempt - 1);
  const writeImport=(job:ImportJob,write:()=>void)=>store.writeImport(job,write,now);

  /** Records the size of one repository's Git data; only that repository's directory is read. */
  async function measure(repositoryId: number, path: string) {
    try {
      const bytes = await directoryBytes(path);
      assertRepositoryFence();
      assertStorageCapacity('database', storageMetadataBytes, storageMetadataInodes);
      store.setGitBytes(repositoryId, bytes);
    } catch (error) {
      if (isWorkerStorageCapacityError(error)) throw error instanceof StorageCapacityError ? error : new StorageCapacityError();
      if (error instanceof WorkerAccessLost || error instanceof WorkerAccessPending || isStoreBusy(error)) throw error;
    }
  }

  /** Measures repositories stored before sizes were tracked. */
  async function backfillSizes() {
    for (const repository of store.unmeasuredRepositories()) await measure(repository.id, localRepositoryPath(gitRoot, repository));
  }

  async function importJob(job: ImportJob, startedAt: number, github: GithubClient, recheck?: () => Promise<unknown>): Promise<'retry' | 'lost' | { outcome: 'finished'; cursor?: ImportCursor; stopped?: string } | { outcome: 'rate-limited'; retryAfterMs: number; reason: string }> {
    const { owner, name, repositoryId } = job;
    const gitPath = localRepositoryPath(gitRoot, job);
    assertStorageCapacity('git', storageGitReservationBytes, storageGitReservationInodes);
    const remote = remoteUrl(owner, name);
    assertRepositoryFence();
    await prepareRepository(gitPath, remote);
    assertRepositoryFence();

    // Phase 1: the branch tip alone makes the repository browsable; merged pull requests follow.
    if (job.mode === 'refresh' && !job.targetNumber) {
      let head: string | undefined;
      try {
        assertRepositoryFence();
        head = await fetchBranchHead(gitPath, remote, job.branch);
        await measure(repositoryId, gitPath);
      } catch (error) {
        if (isWorkerStorageCapacityError(error) || isStoreBusy(error)) throw error;
        // Without a fetched tip the merges still resolve, and the repository is read through them.
      }
      if (head) {
        if (recheck) await recheck();
        const verifiedHead = head;
        if (!writeImport(job, () => store.setBrowsable(repositoryId, verifiedHead))) return 'lost';
      }
    }

    assertRepositoryFence();
    const cursor = store.importCursor(repositoryId, job.branch);
    const older = job.mode === 'older' && cursor?.oldest !== undefined && !cursor.exhausted;
    const refreshing = !older && cursor !== undefined;
    const since = store.earliestUnfinished(repositoryId) ?? cursor?.newest?.mergedAt;
    const window = older ? { olderThan: cursor.oldest } : refreshing && since ? { since } : undefined;
    const listLimit = refreshing ? Math.max(job.limit, refreshLimit) : job.limit;
    let retryable = 0;
    // Fetches into one repository run one at a time while pull requests are resolved concurrently.
    let fetching: Promise<unknown> = Promise.resolve();
    const exclusive = <T,>(work: () => Promise<T>): Promise<T> => {
      const checkedWork = () => { assertRepositoryFence(); return work(); };
      const result = fetching.then(checkedWork, checkedWork);
      fetching = result.catch(() => undefined);
      return result;
    };
    let stopped: string | undefined;
    type Stop = 'lost' | 'stopped' | { outcome: 'rate-limited'; retryAfterMs: number; reason: string };
    /** Resolves the listed pulls that are not done yet; returns when the job must stop early. */
    const resolve = async (pulls: Awaited<ReturnType<GithubClient['mergedPulls']>>): Promise<Stop | undefined> => {
      // List results may have arrived after the address was transferred. Verify before staging any metadata.
      if (recheck) await recheck();
      const known = store.mergeStatuses(repositoryId);
      const pending = pulls.filter((pull) => !done(known.get(pull.number) ?? 'queued'));
      if (!writeImport(job, () => {
        if (job.targetNumber === undefined) store.includeInHistory(repositoryId, pulls.map((pull) => pull.number));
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

      const slots = Math.max(1, Math.floor(mergeConcurrency));
      let running = 0;
      const waiting: (() => void)[] = [];
      const acquire = async () => {
        if (running < slots) running += 1;
        else await new Promise<void>((resolve) => waiting.push(resolve));
      };
      const release = () => {
        const next = waiting.shift();
        if (next) next();
        else running -= 1;
      };
      const mergeOf = (listed: (typeof pending)[number]) => ({
        number: listed.number,
        url: `https://github.com/${owner}/${name}/pull/${listed.number}`,
        before: '',
        landed: '',
        mergedAt: listed.mergedAt,
        ...details(listed),
      });

      type Planned = { listed: (typeof pending)[number]; deadline: number; landing?: Awaited<ReturnType<typeof resolveLanding>>; pin?: PinRequest; error?: unknown; lost?: boolean };
      let limited: GithubError | undefined;
      let capacityFailure: StorageCapacityError | undefined;
      /** Asks GitHub about one pull request; its commits are fetched later, together with the rest of its batch. */
      const plan = async (listed: (typeof pending)[number]): Promise<Planned> => {
        await acquire();
        // A pull waiting for a concurrency slot has not started its own import.
        const deadline = mergeMs ? Date.now() + mergeMs : Infinity;
        try {
          assertRepositoryFence();
          if (capacityFailure) return { listed, deadline, error: capacityFailure };
          if (limited) return { listed, deadline, error: limited };
          if (!writeImport(job, () => store.saveMerge(repositoryId, { ...mergeOf(listed), status: 'importing' }))) return { listed, deadline, lost: true };
          let pin: PinRequest | undefined;
          const controller = new AbortController();
          const permissionSignal = currentRepositoryFence()?.signal;
          const signal = permissionSignal ? AbortSignal.any([permissionSignal, controller.signal]) : controller.signal;
          const work = resolveLanding({ github, owner, name, gitPath, remote, exclusive, signal, pin: async (request) => void (pin = request) }, listed);
          const landing = await within(work, mergeMs, () => {
            controller.abort();
            const ending = work.then(() => undefined, () => undefined).finally(() => abandoned.delete(ending));
            abandoned.add(ending);
          });
          assertRepositoryFence();
          return { listed, deadline, landing, pin };
        } catch (error) {
          if (isWorkerStorageCapacityError(error)) capacityFailure ??= error instanceof StorageCapacityError ? error : new StorageCapacityError();
          if (error instanceof GithubError && error.status === 429) limited ??= error;
          return { listed, deadline, error };
        } finally {
          release();
        }
      };
      const settled = new Set<number>();
      const planned = pending.map((listed, index) => plan(listed).finally(() => settled.add(index)));
      const settleAll = () => Promise.all(planned);

      const markWaiting = (items: typeof pending, reason: string) =>
        writeImport(job, () => {
          for (const waitingPull of items) store.saveMerge(repositoryId, { ...mergeOf(waitingPull), status: 'queued', reason });
        });

      const maxBatch = Math.max(1, fetchBatch);
      for (let start = 0; start < pending.length; ) {
        // Wait for the newest open merge, then take the ones after it that are already resolved, so each merge
        // is published as soon as it is resolved while one fetch still covers every merge that is waiting.
        await planned[start];
        let end = start + 1;
        const overBudget = start > 0 && repositoryMs && performance.now() - startedAt >= repositoryMs;
        if (!overBudget) {
          while (end < pending.length && end - start < maxBatch && settled.has(end)) end += 1;
        }
        const batch = await Promise.all(planned.slice(start, end));
        start = end;
        if (capacityFailure) { await settleAll(); throw capacityFailure; }
        if (batch.some((item) => item.lost)) {
          await settleAll();
          return 'lost';
        }
        const fetchable = batch.filter((item) => item.landing && item.pin && !item.error && Date.now() <= item.deadline);
        let pinned: Awaited<ReturnType<typeof pinBatch>>;
        try {
          pinned = fetchable.length
            ? await exclusive(() => pinBatch({ gitPath, remote }, fetchable.map((item) => item.pin!), () => measure(repositoryId, gitPath)))
            : { failures: new Map(), verified: new Map() };
        } catch (error) {
          await settleAll();
          throw error;
        }
        if (recheck) {
          try { await recheck(); } catch (error) { await settleAll(); throw error; }
        }
        let rateLimit: GithubError | undefined;
        const unresolved: typeof pending = [];
        let publishedInBatch = 0;
        for (const item of batch) {
          const { listed } = item;
          const failed = item.error
            ?? (item.landing && item.pin && Date.now() > item.deadline ? new MergeTimeout() : undefined)
            ?? pinned.failures.get(listed.number)
            ?? (pinned.verified.has(listed.number) ? undefined : new ImportFailure(unexpected, true));
          // Once one pull request hit the rate limit, the ones after it wait too, as they would have in order.
          if (rateLimit) {
            unresolved.push(listed);
            continue;
          }
          if (!failed) {
            const published = store.publishImportedMerge(job, { ...mergeOf(listed), ...pinned.verified.get(listed.number)! }, now);
            if (!published) {
              await settleAll();
              return 'lost';
            }
            publishedInBatch += 1;
            if (published.created) onIndexQueued?.();
            // After each successfully published merge, check the time budget; queue anything after this point.
            if (publishedInBatch > 0 && repositoryMs && performance.now() - startedAt >= repositoryMs) {
              rateLimit = undefined;
              const indexInBatch = batch.indexOf(item) + 1;
              const remaining = [...batch.slice(indexInBatch).map((b) => b.listed), ...pending.slice(start)];
              if (remaining.length) {
                await settleAll();
                stopped = `The import reached its time limit of ${seconds(repositoryMs)}; ${remaining.length} merged PRs are left to import.`;
                if (!markWaiting(remaining, stopped)) return 'lost';
                return 'stopped';
              }
            }
            continue;
          }
          if (isStoreBusy(failed)) {
            await settleAll();
            throw failed;
          }
          if (failed instanceof GithubError && failed.status === 429) {
            rateLimit = failed;
            unresolved.push(listed);
            continue;
          }
          const failure =
            failed instanceof MergeTimeout
              ? { reason: `Importing this merged PR took longer than its limit of ${seconds(mergeMs)}.`, retryable: false }
              : failed instanceof ImportFailure || failed instanceof GithubError
              ? { reason: failed.message, retryable: failed.retryable }
              : { reason: unexpected, retryable: true };
          if (failure.retryable) retryable += 1;
          if (!writeImport(job, () => store.saveMerge(repositoryId, { ...mergeOf(listed), status: 'failed', reason: failure.reason }))) {
            await settleAll();
            return 'lost';
          }
        }
        if (rateLimit) {
          await settleAll();
          const retryAfterMs = resetMs(rateLimit.resetAt) ?? backoffAt(job);
          const reason = `${rateLimit.message} Retrying after ${resetTime(retryAfterMs)}.`;
          const later = pending.slice(start);
          if (!markWaiting([...unresolved, ...later], reason)) return 'lost';
          return { outcome: 'rate-limited', retryAfterMs, reason };
        }
        if (start < pending.length && repositoryMs && performance.now() - startedAt >= repositoryMs) {
          await settleAll();
          stopped = `The import reached its time limit of ${seconds(repositoryMs)}; ${pending.length - start} merged PRs are left to import.`;
          if (!markWaiting(pending.slice(start), stopped)) return 'lost';
          return 'stopped';
        }
      }
      return undefined;
    };

    if (job.targetNumber !== undefined) {
      // Do not list GitHub history or move its cursor for a single requested merge.
      const target = store.importTarget(repositoryId, job.targetNumber);
      if (!target) throw new ImportFailure('The requested PR is no longer queued.', false);
      const stop = await resolve([target]);
      if (stop && stop !== 'stopped') return stop;
      await measure(repositoryId, gitPath);
      return retryable && job.attempt < job.maxAttempts ? 'retry' : { outcome: 'finished' };
    }

    // A small first page lets the first merges appear quickly; the full listing follows.
    let pulls: Awaited<ReturnType<GithubClient['mergedPulls']>> | undefined;
    if (listLimit > firstPageSize) {
      assertRepositoryFence();
      const first = await github.mergedPulls(owner, name, job.branch, firstPageSize, window);
      const stop = await resolve(first);
      if (stop === 'stopped') return { outcome: 'finished', cursor: advanceCursor(cursor, first, older ? 'older' : 'refresh', first.length), stopped };
      if (stop) return stop;
      // A short first page of an unfiltered listing already holds every merge.
      if (!window && first.length < firstPageSize) pulls = first;
    }
    if (!pulls) {
      assertRepositoryFence();
      pulls = await github.mergedPulls(owner, name, job.branch, listLimit, window);
      const stop = await resolve(pulls);
      if (stop === 'stopped') return { outcome: 'finished', cursor: advanceCursor(cursor, pulls, older ? 'older' : 'refresh', job.limit), stopped };
      if (stop) return stop;
    }
    await measure(repositoryId, gitPath);
    if (retryable && job.attempt < job.maxAttempts) return 'retry';
    return { outcome: 'finished', cursor: advanceCursor(cursor, pulls, older ? 'older' : 'refresh', job.limit) };
  }

  /** Summarises the stored merges once the job has ended. */
  function finish(job: ImportJob, error?: string, stopped?: string) {
    const merges = [...store.mergeStatuses(job.repositoryId, true).values()];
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
      const reason = partial === 1
        ? '1 merged PR uses the submitted patch because its landed range could not be proven.'
        : `${partial} merged PRs use the submitted patch because their landed range could not be proven.`;
      store.setRepositoryStatus(job.repositoryId, 'partial', reason);
    } else {
      store.setRepositoryStatus(job.repositoryId, 'ready');
    }
  }

  const retry = (job: ImportJob, reason: string, at: number, repositoryReason?: string) => {
    writeImport(job, () => {
      if (job.targetNumber !== undefined) {
        store.setTargetImportState(job.repositoryId, job.targetNumber, 'queued', reason);
      } else store.setRepositoryStatus(job.repositoryId, store.hasHead(job.repositoryId) ? 'browsable' : 'queued', repositoryReason);
      if(!store.retryJob(job,reason,at,now))throw new WorkerAccessLost();
    });
  };

  async function processJob(job: ImportJob) {
    try {
      const startedAt = performance.now();
      // A queued job can outlive admission. Verify its original identity before any Git or PR work.
      const binding = store.importIdentity(job.owner, job.name);
      if (job.artifactKey && (!binding || job.artifactKey !== binding.artifactKey || !store.ownsCurrentJob(job,now()))) return;
      const github = binding ? publicGithub : legacyGithub;
      if (!github) throw new GithubError('Anonymous import verification is unavailable.', 503, true);
      const recheck = binding ? async () => {
        assertRepositoryFence();
        const verified = await publicImportProof(store, publicGithub, job, binding);
        assertRepositoryFence();
        return verified;
      } : undefined;
      const identity = recheck ? await recheck() : await github.repository(job.owner, job.name);
      if (identity.owner.toLowerCase() !== job.owner.toLowerCase() || identity.name.toLowerCase() !== job.name.toLowerCase()) {
        throw new GithubError('The repository has moved. Open its current GitHub URL to import it.', 404, false);
      }
      if (!store.extendLease(job, now, leaseMs)) return;
      if (!job.branch) {
        // Older queued jobs may not yet have a default branch; use the same proof, not a second request.
        if(!store.setDefaultBranch(job,identity.defaultBranch,now))return;
        job = { ...job, branch: identity.defaultBranch };
      }
      const outcome = await importJob(job, startedAt, github, recheck);
      if (typeof outcome === 'object' && outcome.outcome === 'rate-limited') {
        retry(job, outcome.reason, outcome.retryAfterMs, outcome.reason);
      } else if (outcome === 'retry') {
        retry(job, 'Some commits could not be fetched.', backoffAt(job));
      } else if (typeof outcome === 'object') {
        if (recheck) await recheck();
        writeImport(job, () => {
          if (outcome.cursor) store.saveImportCursor(job.repositoryId, job.branch, outcome.cursor);
          if (job.targetNumber === undefined) finish(job, undefined, outcome.stopped);
          else {
            // Older databases store the completed history summary as text. Only replace the
            // generated failure count: an unrelated GitHub, budget or job error is still valid.
            const reason = store.settledHistoryReason(job.repositoryId, job.targetNumber);
            if (reason && /^\d+ of \d+ merged PRs could not be imported\.$/.test(reason)) finish(job);
          }
          if(!store.completeJob(job,now))throw new WorkerAccessLost();
        });
      }
    } catch (error) {
      if (isWorkerStorageCapacityError(error)) { await settleAbandoned(); throw error; }
      if (error instanceof WorkerAccessLost || error instanceof WorkerAccessPending || isStoreBusy(error)) throw error;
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
        writeImport(job, () => {
          if (job.targetNumber !== undefined) store.setTargetImportState(job.repositoryId, job.targetNumber, 'failed', failure.reason);
          else finish(job, failure.reason);
          if(!store.failJob(job,failure.reason,now))throw new WorkerAccessLost();
        });
      }
    }
  }

  async function runOnce() {
    if (stopping) return false;
    let job: ImportJob | undefined;
    try {
      assertStorageCapacity('database', storageMetadataBytes, storageMetadataInodes);
      assertStorageCapacity('git', storageGitReservationBytes, storageGitReservationInodes);
      job = store.claimJob(now(), leaseMs, { perVisitor });
    } catch (error) {
      if (isWorkerStorageCapacityError(error) || isStoreBusy(error)) return false;
      throw error;
    }
    if (!job) return false;
    const active = job;
    let heartbeat: ReturnType<typeof setInterval> | undefined;
    try {
      // Recheck after claiming, before even resolving public metadata/remote.
      assertStorageCapacity('git', storageGitReservationBytes, storageGitReservationInodes);
      await withJobRepositoryFence(store, proof, active, now, async () => {
        heartbeat = setInterval(() => {
          try {
            assertRepositoryFence();
            if(!store.extendLease(active,now,leaseMs)&&heartbeat)clearInterval(heartbeat);
          } catch (error) {
            if (heartbeat) clearInterval(heartbeat);
            if (!proof && !isStoreBusy(error)) console.error('Could not renew the import lease.', error);
          }
        }, Math.max(1, Math.floor(leaseMs / 3)));
        await processJob(active);
      });
    } catch (error) {
      if (handleWorkerAccessError(error, store, proof, active, now)) return true;
      if (!isStoreBusy(error)) throw error;
      await releaseLockedJob(store, active, now() + retryDelayMs, leaseMs,now);
    } finally {
      if (heartbeat) clearInterval(heartbeat);
    }
    return true;
  }

  /** Runs due jobs with up to `concurrency` at a time until none is left. */
  async function drain() {
    const worker = async () => {
      while (!stopping && await runOnce());
    };
    await Promise.all(Array.from({ length: Math.max(1, concurrency) }, worker));
    await settleAbandoned();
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
      do {
        while (running) await running;
        await settleAbandoned();
      } while (running);
    },
    start: (intervalMs) => {
      stopping = false;
      void backfillSizes().catch(() => undefined);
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
