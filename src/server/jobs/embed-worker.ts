import { assertStorageCapacity, storageMetadataBytes, storageMetadataInodes } from '../capacity/index.ts';
import { assertRepositoryFence } from '../access/index.ts';
import { handleWorkerAccessError, isWorkerStorageCapacityError, withJobRepositoryFence, WorkerAccessLost } from './job-fence.ts';
import type { RepositoryProofChecker } from './repository-visibility.ts';
// Background embedding: its own job type with the lowest priority. It runs only when no index job is due, only for
// repositories a visitor has asked about, and stops for the rest of the UTC day once the shared token budget is used.
import type { EmbeddingProgress } from '../embeddings/index.ts';
import { localRepositoryPath } from '../merges/index.ts';
import type { SieUsageEntry, SieUsageSink } from '../sie/index.ts';
import { isStoreBusy, type EmbedJob, type Store } from '../store/index.ts';

export interface EmbedWorkerOptions {
  store: Store;
  proof?: RepositoryProofChecker;
  /** Directory that holds `<owner>/<name>.git` repositories. */
  gitRoot: string;
  /** Embeds the landed revision of a merge; `observe` receives each model call of the run. */
  embed: (target: { repository: string; repositoryPath: string; commit: string }, observe: SieUsageSink) => Promise<EmbeddingProgress | undefined>;
  /** Input tokens all visitors together may embed per UTC day. */
  dailyTokens: number;
  leaseMs?: number;
  /** Delay before a failed run is tried again. */
  retryDelayMs?: number;
  now?: () => number;
  /** Receives one structured line per job; defaults to the server log. */
  log?: (line: Record<string, unknown>) => void;
}

export interface EmbedWorker {
  /** Claims and runs the next embedding job; resolves to false when none may run now. */
  runOnce(): Promise<boolean>;
  /** Runs jobs one after another until none may run. */
  drain(): Promise<void>;
  start(intervalMs: number): void;
  idle(): Promise<void>;
  stop(): void;
}

const dayMs = 24 * 60 * 60 * 1000;

export function createEmbedWorker({
  store,
  proof,
  gitRoot,
  embed,
  dailyTokens,
  leaseMs = 10 * 60_000,
  retryDelayMs = 60_000,
  now = Date.now,
  log = (line) => console.info(JSON.stringify(line)),
}: EmbedWorkerOptions): EmbedWorker {
  let current: Promise<void> | undefined;
  let timer: NodeJS.Timeout | undefined;
  let stopping = false;

  const nextDay = () => Math.floor(now() / dayMs + 1) * dayMs;
  const exhausted = () => store.embedTokensToday(now()) >= dailyTokens;

  async function run(job: EmbedJob) {
    const began = performance.now();
    const entry = { repository: `${job.owner}/${job.name}`, merge: job.number };
    const tally = { calls: 0, credits: 0 };
    const observe = {
      record: (call: SieUsageEntry) => {
        tally.calls += 1;
        tally.credits += call.creditsCharged;
      },
    };
    const summary = (status: string, extra: Record<string, unknown> = {}) =>
      log({ event: 'embed-job', ...entry, status, ...tally, durationMs: Math.round(performance.now() - began), ...extra });
    try {
      await withJobRepositoryFence(store, proof, job, now, async () => {
        const progress = await embed({ repository: entry.repository, repositoryPath: localRepositoryPath(gitRoot, job), commit: job.landed }, observe);
        assertRepositoryFence();
        if (!progress || progress.status === 'done') {
          if(!store.completeJob(job,now))throw new WorkerAccessLost();
          summary(progress ? 'done' : 'skipped', { chunks: progress?.total ?? 0 });
        } else if (exhausted()) {
          if(!store.releaseJob(job,nextDay(),now))throw new WorkerAccessLost();
          summary('paused', { chunks: progress.done, reason: 'Daily embedding budget used up.' });
        } else if (job.attempt < job.maxAttempts) {
          if(!store.retryJob(job,'Embedding was unavailable.',now()+retryDelayMs,now))throw new WorkerAccessLost();
          summary('retry', { chunks: progress.done });
        } else {
          if(!store.failJob(job,'Embedding was unavailable.',now))throw new WorkerAccessLost();
          summary('failed', { chunks: progress.done });
        }
      });
    } catch (error) {
      if (handleWorkerAccessError(error, store, proof, job, now)) return;
      try {
        const retry=job.attempt<job.maxAttempts;
        const recorded=retry?store.retryJob(job,'Embedding failed.',now()+retryDelayMs,now):store.failJob(job,'Embedding failed.',now);
        if(recorded)summary(retry?'retry':'failed',{reason:error instanceof Error?error.message.slice(0,300):'unknown'});
      } catch (writeError) {
        if (!isStoreBusy(writeError)) throw writeError;
      }
    }
  }

  const runOnce = async () => {
    if (stopping || current) return false;
    let job: EmbedJob | undefined;
    try {
      if (exhausted()) return false;
      assertStorageCapacity('database', storageMetadataBytes, storageMetadataInodes);
      job = store.claimEmbedJob(now(), leaseMs);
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
      (error) => console.error('Embedding job failed.', error),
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
