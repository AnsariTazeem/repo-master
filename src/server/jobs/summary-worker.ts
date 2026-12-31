import { assertStorageCapacity, storageMetadataBytes, storageMetadataInodes } from '../capacity/index.ts';
import { assertRepositoryFence } from '../access/index.ts';
import { handleWorkerAccessError, isWorkerStorageCapacityError, withJobRepositoryFence, WorkerAccessLost } from './job-fence.ts';
import type { RepositoryProofChecker } from './repository-visibility.ts';
// Background summaries: the lowest-priority job kind. It runs only when no import or index job is due, stops for the
// rest of the UTC day once the daily generation budget is used, and writes at most a fixed number per repository per day.
import { type Store, type SummaryJob, isStoreBusy } from '../store/index.ts';

export type SummaryJobOutcome = 'written' | 'unavailable' | 'budget';

export interface SummaryWorkerOptions {
  store: Store;
  proof?: RepositoryProofChecker;
  /** Writes the summary of the job's merge; `budget` means the daily generation budget is used up. */
  write: (job: Pick<SummaryJob, 'owner' | 'name' | 'number'>) => Promise<SummaryJobOutcome>;
  /** True when the daily generation budget is already used up, so no job is claimed. */
  exhausted: () => boolean;
  /** Most summaries one repository may start per UTC day. */
  perRepositoryDaily: number;
  leaseMs?: number;
  retryDelayMs?: number;
  now?: () => number;
  log?: (line: Record<string, unknown>) => void;
}

export interface SummaryWorker {
  runOnce(): Promise<boolean>;
  drain(): Promise<void>;
  start(intervalMs: number): void;
  idle(): Promise<void>;
  stop(): void;
}

const dayMs = 24 * 60 * 60 * 1000;

export function createSummaryWorker({
  store,
  proof,
  write,
  exhausted,
  perRepositoryDaily,
  leaseMs = 5 * 60_000,
  retryDelayMs = 60_000,
  now = Date.now,
  log = (line) => console.info(JSON.stringify(line)),
}: SummaryWorkerOptions): SummaryWorker {
  let current: Promise<void> | undefined;
  let timer: NodeJS.Timeout | undefined;
  let stopping = false;

  async function run(job: SummaryJob) {
    const began = performance.now();
    const entry = { event: 'summary-job', repository: `${job.owner}/${job.name}`, merge: job.number };
    try {
      await withJobRepositoryFence(store, proof, job, now, async () => {
        const outcome = await write(job);
        assertRepositoryFence();
        const recorded=outcome==='written'?store.completeJob(job,now):
          outcome==='budget'?store.releaseJob(job,Math.floor(now()/dayMs+1)*dayMs,now):
          job.attempt<job.maxAttempts?store.retryJob(job,'The summary was unavailable.',now()+retryDelayMs,now):
          store.failJob(job,'The summary was unavailable.',now);
        if(!recorded)throw new WorkerAccessLost();
        log({ ...entry, status: outcome, durationMs: Math.round(performance.now() - began) });
      });
    } catch (error) {
      if (handleWorkerAccessError(error, store, proof, job, now)) return;
      try {
        const retry=job.attempt<job.maxAttempts;
        const recorded=retry?store.retryJob(job,'The summary failed.',now()+retryDelayMs,now):store.failJob(job,'The summary failed.',now);
        if(recorded)log({...entry,status:retry?'retry':'failed',reason:error instanceof Error?error.message.slice(0,300):'unknown'});
      } catch (writeError) {
        if (!isStoreBusy(writeError)) throw writeError;
      }
    }
  }

  const runOnce = async () => {
    if (stopping || current) return false;
    let job: SummaryJob | undefined;
    try {
      if (exhausted()) return false;
      assertStorageCapacity('database', storageMetadataBytes, storageMetadataInodes);
      job = store.claimSummaryJob(now(), leaseMs, perRepositoryDaily);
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
      (error) => console.error('Summary job failed.', error),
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
