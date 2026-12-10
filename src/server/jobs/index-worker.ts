// Background indexing: claims queued merge jobs, fetches the files a merge needs, indexes both of its revisions and
// publishes the snapshots with the job's completion in one transaction.
import { inspectLandedChanges } from '../git/index.ts';
import { type PublishInput, type SnapshotRecord, buildRevisionSnapshot, isSourcePath } from '../indexing/index.ts';
import type { IndexJob, Store } from '../store/index.ts';
import { localRepositoryPath, prepareMergeBlobs } from '../merges/index.ts';

export interface IndexWorkerOptions {
  store: Store;
  /** Directory that holds `<owner>/<name>.git` repositories. */
  gitRoot: string;
  /** Jobs indexed at the same time. */
  concurrency?: number;
  /** Longest time one attempt may run before it is retried or failed. */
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
    let expired = false;
    const heartbeat = setInterval(() => store.extendLease(job, now(), leaseMs), Math.max(1, Math.floor(leaseMs / 3)));
    let timer: NodeJS.Timeout | undefined;
    const limitReached = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        expired = true;
        reject(new TimedOut());
      }, jobTimeoutMs);
    });
    try {
      await Promise.race([index(job, () => expired), limitReached]);
      clearTimeout(timer);
      await embedLanded(job);
    } catch (error) {
      if (error instanceof Superseded) return;
      const reason = error instanceof TimedOut ? timedOutReason : failedReason;
      if (job.attempt < job.maxAttempts) store.retryJob(job, reason, now() + retryDelayMs * 2 ** (job.attempt - 1));
      else store.failJob(job, reason);
    } finally {
      clearInterval(heartbeat);
      clearTimeout(timer);
    }
  }

  const running = new Set<Promise<void>>();
  const claim = () => {
    const job = store.claimIndexJob(now(), leaseMs);
    if (!job) return undefined;
    const active = run(job).finally(() => {
      running.delete(active);
      if (loop) pump();
    });
    running.add(active);
    return active;
  };
  const pump = () => {
    while (running.size < limit && claim());
  };

  let loop: NodeJS.Timeout | undefined;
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
      while (running.size) await Promise.all(running);
    },
    start: (intervalMs) => {
      loop ??= setInterval(pump, intervalMs);
      loop.unref();
      pump();
    },
    stop: () => {
      if (loop) clearInterval(loop);
      loop = undefined;
    },
  };
}
