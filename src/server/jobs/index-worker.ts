// Background indexing: claims queued merge jobs, fetches the files a merge needs, indexes both of its revisions and
// publishes the snapshots with the job's completion in one transaction.
import { inspectLandedChanges } from '../git/index.ts';
import { type PublishInput, type SnapshotRecord, buildRevisionSnapshot, isSourcePath } from '../indexing/index.ts';
import { isStoreBusy, releaseLockedJob, type IndexJob, type Store } from '../store/index.ts';
import { localRepositoryPath, prepareMergeBlobs } from '../merges/index.ts';

export interface IndexWorkerOptions {
  store: Store;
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
  /**
   * Runs after a merge's index is published, in the slot of the job that queued it, for the landed revision.
   * It must not throw to the worker's caller; a failure leaves the merge indexed and search lexical.
   */
  embed?: (target: { repository: string; repositoryPath: string; commit: string }) => Promise<unknown>;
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
  /** Resolves when no claimed job is running. */
  idle(): Promise<void>;
  stop(): void;
}

import { defaultWorkerCount, maxWorkerCount } from '../config/index.ts';
export { defaultWorkerCount, maxWorkerCount, workerCount } from '../config/index.ts';
export const defaultJobTimeoutMs = 10 * 60_000;
const steps = 4;

class Superseded extends Error {}
class TimedOut extends Error {}

const failedReason = 'The merge could not be indexed from the local Git data.';
const timedOutReason = 'Indexing took longer than the time allowed.';

export function createIndexWorker({
  store,
  gitRoot,
  concurrency = defaultWorkerCount,
  perVisitor = 0,
  jobTimeoutMs = defaultJobTimeoutMs,
  leaseMs = 120_000,
  retryDelayMs = 5_000,
  now = Date.now,
  embed,
}: IndexWorkerOptions): IndexWorker {
  const limit = Math.max(1, Math.min(concurrency, maxWorkerCount));

  async function index(job: IndexJob, expired: () => boolean) {
    const repository = `${job.owner}/${job.name}`;
    const repositoryPath = localRepositoryPath(gitRoot, job);
    const step = (done: number) => {
      if (expired()) throw new TimedOut();
      if (!store.extendLease(job, now(), leaseMs) || !store.setIndexProgress(job, done, steps)) throw new Superseded();
    };

    step(0);
    const { files } = await inspectLandedChanges(repositoryPath, job.before, job.landed);
    if (expired()) throw new TimedOut();
    const changedPaths = files.map((file) => file.path);
    const blobs = await prepareMergeBlobs(repositoryPath, { before: job.before, landed: job.landed });
    step(1);

    const snapshots: Array<{ input?: PublishInput; existing?: SnapshotRecord }> = [];
    if (files.some((file) => isSourcePath(file.path))) {
      let done = 1;
      for (const commit of [job.landed, job.before]) {
        const built = await buildRevisionSnapshot({ graph: store.graph, repositoryPath, repository, commit, changedPaths, blobs });
        snapshots.push('existing' in built ? { existing: built.existing } : { input: built.input });
        step((done += 1));
      }
    } else {
      step(3);
    }

    const omitted = snapshots.some((snapshot) => (snapshot.input?.coverage ?? snapshot.existing!.coverage).omittedFiles > 0);
    const outcome = blobs.skipped.length > 0 || omitted ? 'partial' : 'indexed';
    if (expired()) throw new TimedOut();
    const inputs = snapshots.flatMap((snapshot) => (snapshot.input ? [snapshot.input] : []));
    if (!store.publishIndex(job, inputs, outcome)) throw new Superseded();
  }

  /** Embeds the landed revision once the merge is searchable; progress is recorded by the embedder. */
  async function embedLanded(job: IndexJob) {
    if (!embed) return;
    try {
      await embed({ repository: `${job.owner}/${job.name}`, repositoryPath: localRepositoryPath(gitRoot, job), commit: job.landed });
    } catch {
      // The merge stays indexed; search for it stays lexical until a later run embeds it.
    }
  }

  async function run(job: IndexJob) {
    const deadline = performance.now() + jobTimeoutMs;
    const expired = () => performance.now() >= deadline;
    const heartbeat = setInterval(() => {
      try {
        store.extendLease(job, now(), leaseMs);
      } catch (error) {
        if (!isStoreBusy(error)) console.error('Could not renew the indexing lease.', error);
      }
    }, Math.max(1, Math.floor(leaseMs / 3)));
    try {
      await index(job, expired);
      clearInterval(heartbeat);
      await embedLanded(job);
    } catch (error) {
      if (error instanceof Superseded) return;
      if (isStoreBusy(error)) {
        await releaseLockedJob(store, job, now() + retryDelayMs, leaseMs);
        return;
      }
      const reason = error instanceof TimedOut ? timedOutReason : failedReason;
      try {
        if (job.attempt < job.maxAttempts) store.retryJob(job, reason, now() + retryDelayMs * 2 ** (job.attempt - 1));
        else store.failJob(job, reason);
      } catch (writeError) {
        if (!isStoreBusy(writeError)) throw writeError;
        await releaseLockedJob(store, job, now() + retryDelayMs, leaseMs);
      }
    } finally {
      clearInterval(heartbeat);
    }
  }

  const running = new Set<Promise<void>>();
  let loop: NodeJS.Timeout | undefined;
  let stopping = false;
  const claim = () => {
    if (stopping) return undefined;
    let job: IndexJob | undefined;
    try {
      job = store.claimIndexJob(now(), leaseMs, { perVisitor });
    } catch (error) {
      if (isStoreBusy(error)) return undefined;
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
    idle: async () => {
      while (running.size) await Promise.allSettled(running);
    },
    start: (intervalMs) => {
      stopping = false;
      loop ??= setInterval(pump, intervalMs);
      loop.unref();
      pump();
    },
    stop: () => {
      stopping = true;
      if (loop) clearInterval(loop);
      loop = undefined;
    },
  };
}
