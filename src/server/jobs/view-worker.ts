import { assertStorageCapacity, storageMetadataBytes, storageMetadataInodes } from '../capacity/index.ts';
import { assertRepositoryFence } from '../access/index.ts';
import { handleWorkerAccessError, isWorkerStorageCapacityError, withJobRepositoryFence, WorkerAccessLost } from './job-fence.ts';
import type { RepositoryProofChecker } from './repository-visibility.ts';
// Background view precompute: claims queued view jobs and fills the merge view cache before anyone opens the page.
// Runs at lower priority than import and index jobs, and before summary jobs. One job at a time per worker.
import { isStoreBusy, type Store, type ViewJob } from '../store/index.ts';
import { type MergeRecord, type RepositoryRecord, findRepository } from '../repositories/index.ts';
import type { ViewService } from '../views/index.ts';
import type { CatalogSource } from '../repositories/index.ts';

export interface ViewWorkerOptions {
  store: Store;
  proof?: RepositoryProofChecker;
  source: CatalogSource;
  views: ViewService;
  leaseMs?: number;
  retryDelayMs?: number;
  now?: () => number;
  log?: (line: Record<string, unknown>) => void;
}

export interface ViewWorker {
  runOnce(): Promise<boolean>;
  drain(): Promise<void>;
  start(intervalMs: number): void;
  idle(): Promise<void>;
  stop(): void;
}

export function createViewWorker({
  store,
  proof,
  source,
  views,
  leaseMs = 5 * 60_000,
  retryDelayMs = 30_000,
  now = Date.now,
  log = (line) => console.info(JSON.stringify(line)),
}: ViewWorkerOptions): ViewWorker {
  let current: Promise<void> | undefined;
  let timer: NodeJS.Timeout | undefined;
  let stopping = false;

  async function run(job: ViewJob) {
    const began = performance.now();
    const entry = { event: 'view-job', repository: `${job.owner}/${job.name}`, merge: job.number };
    try {
      await withJobRepositoryFence(store, proof, job, now, async () => {
        assertRepositoryFence();
        const repository = findRepository(source, job.owner, job.name) as RepositoryRecord | undefined;
        const merge = repository?.merges.find((candidate) => candidate.number === job.number) as MergeRecord | undefined;
        if (!repository || !merge) {
          if(!store.completeJob(job,now))throw new WorkerAccessLost();
          log({ ...entry, status: 'skipped', reason: 'merge not found', durationMs: Math.round(performance.now() - began) });
          return;
        }
        if (!(await views.warm(repository, merge))) throw new Error('The indexed merge view is unavailable.');
        assertRepositoryFence();
        if(!store.completeJob(job,now))throw new WorkerAccessLost();
        log({ ...entry, status: 'done', durationMs: Math.round(performance.now() - began) });
      });
    } catch (error) {
      if (handleWorkerAccessError(error, store, proof, job, now)) return;
      try {
        const retry=job.attempt<job.maxAttempts;
        const recorded=retry?store.retryJob(job,'The view could not be precomputed.',now()+retryDelayMs,now):store.failJob(job,'The view could not be precomputed.',now);
        if(recorded)log({...entry,status:retry?'retry':'failed',reason:error instanceof Error?error.message.slice(0,300):'unknown'});
      } catch (writeError) {
        if (!isStoreBusy(writeError)) throw writeError;
      }
    }
  }

  const runOnce = async () => {
    if (stopping || current) return false;
    let job: ViewJob | undefined;
    try {
      assertStorageCapacity('database', storageMetadataBytes, storageMetadataInodes);
      job = store.claimViewJob(now(), leaseMs);
    } catch (error) {
      if (isWorkerStorageCapacityError(error) || isStoreBusy(error)) return false;
      throw error;
    }
    if (!job) return false;
    current = run(job).finally(() => {
      current = undefined;
    });
    await current;
    return true;
  };

  const tick = () => {
    void runOnce().then(
      (ran) => {
        if (ran && timer) tick();
      },
      (error) => console.error('View precompute job failed.', error),
    );
  };

  return {
    runOnce,
    async drain() {
      while (await runOnce());
    },
    start(intervalMs) {
      stopping = false;
      timer ??= setInterval(tick, intervalMs);
      timer.unref();
      tick();
    },
    idle: async () => {
      while (current) await current.catch(() => undefined);
    },
    stop() {
      stopping = true;
      if (timer) clearInterval(timer);
      timer = undefined;
    },
  };
}
