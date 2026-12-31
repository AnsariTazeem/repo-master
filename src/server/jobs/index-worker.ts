import { assertStorageCapacity, storageMetadataBytes, storageMetadataInodes } from '../capacity/index.ts';
import { assertRepositoryFence, repositoryDataKey } from '../access/index.ts';
import { handleWorkerAccessError, isWorkerStorageCapacityError, withJobRepositoryFence } from './job-fence.ts';
import type { RepositoryProofChecker } from './repository-visibility.ts';
// Background indexing: claims queued merge jobs, fetches the files a merge needs, indexes both of its revisions and
// publishes the snapshots with the job's completion in one transaction.
import { inspectLandedChanges } from '../git/index.ts';
import { type PublishInput, type SnapshotRecord, buildRevisionSnapshot, changeKey, isSourcePath } from '../indexing/index.ts';
import { isStoreBusy, releaseLockedJob, type IndexJob, type Store } from '../store/index.ts';
import { localRepositoryPath, prepareMergeBlobs } from '../merges/index.ts';

export interface IndexWorkerOptions {
  store: Store;
  proof?: RepositoryProofChecker;
  /** Directory that holds `<owner>/<name>.git` repositories. */
  gitRoot: string;
  /** Jobs indexed at the same time. */
  concurrency?: number;
  /** Most indexing jobs one visitor's imports may have running at once; 0 means no limit. */
  perVisitor?: number;
  /** Time before an attempt stops at its next indexing checkpoint and is retried or failed. */
  jobTimeoutMs?: number;
  leaseMs?: number;
  /** Delay before the first retry; it doubles with each attempt. */
  retryDelayMs?: number;
  now?: () => number;
  /** Receives one structured line per job start, finish and failure; defaults to the server log. */
  log?: (line: Record<string, unknown>) => void;
  /** Time with due jobs and none running after which the claim loop is restarted. */
  watchdogMs?: number;
}

export interface IndexWorker {
  /** Claims and runs the next due job; resolves to false when none is due. */
  runOnce(): Promise<boolean>;
  /** Runs due jobs one after another until none is left. */
  drain(): Promise<void>;
  /** Starts claiming up to the concurrency limit now and on every interval. */
  start(intervalMs: number): void;
  /** Claims due jobs up to the concurrency limit without waiting for them. */
  pump(): void;
  /**
   * Restarts the claim loop when jobs have been due, with none running, for the watchdog time. Runs on its own timer
   * once started; returns whether it restarted the loop.
   */
  watchdog(): boolean;
  /** Resolves when no claimed job is running. */
  idle(): Promise<void>;
  stop(): void;
}

import { defaultWorkerCount, maxWorkerCount } from '../config/index.ts';
export { defaultWorkerCount, maxWorkerCount, workerCount } from '../config/index.ts';
export const defaultJobTimeoutMs = 10 * 60_000;
export const defaultWatchdogMs = 60_000;
const steps = 4;

class Superseded extends Error {}
class TimedOut extends Error {}

const failedReason = 'The merge could not be indexed from the local Git data.';
const timedOutReason = 'Indexing took longer than the time allowed.';

export function createIndexWorker({
  store,
  proof,
  gitRoot,
  concurrency = defaultWorkerCount,
  perVisitor = 0,
  jobTimeoutMs = defaultJobTimeoutMs,
  leaseMs = 120_000,
  retryDelayMs = 5_000,
  now = Date.now,
  log = (line) => console.info(JSON.stringify(line)),
  watchdogMs = defaultWatchdogMs,
}: IndexWorkerOptions): IndexWorker {
  const limit = Math.max(1, Math.min(concurrency, maxWorkerCount));
  const perRepository = Math.max(1, limit - 1);
  /** Snapshots being built now, so two merges that share a revision build it once. */
  const building = new Map<string, ReturnType<typeof buildRevisionSnapshot>>();
  const buildShared = (options: Parameters<typeof buildRevisionSnapshot>[0]) => {
    const key = `${options.repository}@${options.commit}@${changeKey(options.changedPaths ?? [])}`;
    const pending = building.get(key) ?? buildRevisionSnapshot(options).finally(() => building.delete(key));
    building.set(key, pending);
    return pending;
  };

  async function index(job: IndexJob, expired: () => boolean) {
    const repository = proof ? repositoryDataKey(job) : job.owner + '/' + job.name;
    const repositoryPath = localRepositoryPath(gitRoot, job);
    const step = (done: number) => {
      assertRepositoryFence();
      if (expired()) throw new TimedOut();
      if (!store.extendLease(job, now, leaseMs) || !store.setIndexProgress(job, done, steps,now)) throw new Superseded();
    };

    step(0);
    const { files } = await inspectLandedChanges(repositoryPath, job.before, job.landed);
    assertRepositoryFence();
    if (expired()) throw new TimedOut();
    const changedPaths = files.map((file) => file.path);
    const blobs = await prepareMergeBlobs(repositoryPath, { before: job.before, landed: job.landed });
    step(1);

    const snapshots: Array<{ input?: PublishInput; existing?: SnapshotRecord }> = [];
    if (files.some((file) => isSourcePath(file.path))) {
      let done = 1;
      for (const commit of [job.landed, job.before]) {
        const built = await buildShared({ graph: store.graph, repositoryPath, repository, commit, changedPaths, blobs, prepareSources: true });
        snapshots.push('existing' in built ? { existing: built.existing } : { input: built.input });
        step((done += 1));
      }
    } else {
      step(3);
    }

    const omitted = snapshots.some((snapshot) => {
      const coverage = snapshot.input?.coverage ?? snapshot.existing!.coverage;
      return coverage.omittedFiles > 0 || (coverage.search?.notDownloaded ?? 0) > 0 || (coverage.search?.oversized ?? 0) > 0;
    });
    const outcome = blobs.skipped.length > 0 || omitted ? 'partial' : 'indexed';
    if (expired()) throw new TimedOut();
    assertRepositoryFence();
    const inputs = snapshots.flatMap((snapshot) => (snapshot.input ? [snapshot.input] : []));
    if (!store.publishIndex(job, inputs, outcome,now)) throw new Superseded();
  }

  async function run(job: IndexJob) {
    const began = performance.now();
    const deadline = began + jobTimeoutMs;
    const entry = { repository: `${job.owner}/${job.name}`, merge: job.number, attempt: job.attempt };
    const finished = (event: string, extra: Record<string, unknown> = {}) =>
      log({ event, ...entry, durationMs: Math.round(performance.now() - began), ...extra });
    log({ event: 'index-job-start', ...entry });
    const expired = () => performance.now() >= deadline;
    let heartbeat: ReturnType<typeof setInterval> | undefined;
    try {
      await withJobRepositoryFence(store, proof, job, now, async () => {
        heartbeat = setInterval(() => {
          try {
            if(expired()){if(heartbeat)clearInterval(heartbeat);return;}
            assertRepositoryFence();
            if(!store.extendLease(job,now,leaseMs)&&heartbeat)clearInterval(heartbeat);
          } catch (error) {
            // Stop renewing a superseded/expired original grant.
            if (heartbeat) clearInterval(heartbeat);
            if (!proof && !isStoreBusy(error)) console.error('Could not renew the indexing lease.', error);
          }
        }, Math.max(1, Math.floor(leaseMs / 3)));
        await index(job, expired);
        finished('index-job-finish');
      });
    } catch (error) {
      if (handleWorkerAccessError(error, store, proof, job, now)) return;
      if (error instanceof Superseded) {
        finished('index-job-failed', { reason: 'superseded' });
        return;
      }
      if (isStoreBusy(error)) {
        const returned=await releaseLockedJob(store,job,now()+retryDelayMs,leaseMs,now);
        finished('index-job-failed',{reason:returned?'database busy, job returned to the queue':'database busy, disposition not recorded'});
        return;
      }
      const reason = error instanceof TimedOut ? timedOutReason : failedReason;
      try {
        const retry=job.attempt<job.maxAttempts;
        const recorded=retry?store.retryJob(job,reason,now()+retryDelayMs*2**(job.attempt-1),now):store.failJob(job,reason,now);
        if(recorded)finished('index-job-failed',{reason:error instanceof Error?error.message.slice(0,300):reason,willRetry:retry});
      } catch (writeError) {
        if (!isStoreBusy(writeError)) throw writeError;
        await releaseLockedJob(store, job, now() + retryDelayMs, leaseMs,now);
      }
    } finally {
      if (heartbeat) clearInterval(heartbeat);
    }
  }

  const running = new Set<Promise<void>>();
  let loop: NodeJS.Timeout | undefined;
  let guard: NodeJS.Timeout | undefined;
  let loopMs = 2_000;
  let stalledSince: number | undefined;
  let stopping = false;
  const claim = () => {
    if (stopping) return undefined;
    let job: IndexJob | undefined;
    try {
      assertStorageCapacity('database', storageMetadataBytes, storageMetadataInodes);
      job = store.claimIndexJob(now(), leaseMs, { perVisitor, perRepository });
    } catch (error) {
      if (isWorkerStorageCapacityError(error) || isStoreBusy(error)) return undefined;
      throw error;
    }
    if (!job) return undefined;
    const active = run(job).finally(() => {
      running.delete(active);
      if (loop) pump();
    });
    running.add(active);
    return active;
  };
  const pump = () => {
    try {
      while (running.size < limit) {
        const active = claim();
        if (!active) break;
        void active.catch((error) => console.error('Indexing job failed.', error));
      }
    } catch (error) {
      console.error('Could not claim an indexing job.', error);
    }
  };

  const startLoop = () => {
    if (loop) clearInterval(loop);
    loop = setInterval(pump, loopMs);
    loop.unref();
  };
  const watchdog = () => {
    if (stopping) return false;
    let stalled = false;
    try {
      const { index } = store.queueCounts(now());
      stalled = index.due > 0 && index.running === 0;
    } catch (error) {
      if (!isStoreBusy(error)) console.error('Could not check the indexing queue.', error);
      return false;
    }
    if (!stalled) {
      stalledSince = undefined;
      return false;
    }
    stalledSince ??= now();
    if (now() - stalledSince < watchdogMs) return false;
    stalledSince = undefined;
    log({ event: 'index-watchdog-restart', reason: 'Index jobs were due and none was running.', waitedMs: watchdogMs });
    // Claims that were started but never settled are dropped so they cannot hold the slots.
    running.clear();
    startLoop();
    pump();
    return true;
  };

  const runOnce = async () => {
    const active = claim();
    if (!active) return false;
    await active;
    return true;
  };

  return {
    runOnce,
    async drain() {
      while (await runOnce());
    },
    pump,
    watchdog,
    idle: async () => {
      while (running.size) await Promise.allSettled(running);
    },
    start: (intervalMs) => {
      stopping = false;
      loopMs = intervalMs;
      if (!loop) startLoop();
      guard ??= setInterval(watchdog, Math.max(1_000, Math.min(10_000, Math.floor(watchdogMs / 4))));
      guard.unref();
      pump();
    },
    stop: () => {
      stopping = true;
      if (loop) clearInterval(loop);
      if (guard) clearInterval(guard);
      loop = undefined;
      guard = undefined;
    },
  };
}
