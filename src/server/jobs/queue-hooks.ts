// What the HTTP layer may do to the job queue: move a merge in use to the front, allow embedding after use, and report health.
import { isStoreBusy, type Store } from '../store/index.ts';
import { assertRequiredRepositoryFence } from '../access/index.ts';

/** What the queue of background jobs offers the routes. Failures inside it must never fail a request. */
export interface QueueHooks {
  /** Moves the merge's waiting index job to the front of the queue. */
  prioritize(owner: string, name: string, number: number): void;
  /** Refreshes a graph from an older index format in the background. */
  reindexStale(owner: string, name: string, number: number): boolean;
  /** Notes that a visitor used chat or search on the repository, which allows embedding it. */
  requestEmbedding(owner: string, name: string): void;
  /** Queue length, running count and oldest waiting age per job kind, and the day's embedding tokens. */
  health(): QueueHealth;
}

export interface QueueHealth {
  index: { queued: number; running: number; oldestWaitSeconds: number };
  embed: { queued: number; running: number; oldestWaitSeconds: number };
  embeddingTokens: { today: number; dailyLimit: number };
}

export interface QueueHooksOptions {
  store: Store;
  /** Input tokens all visitors together may embed per UTC day; reported with the day's count. */
  dailyEmbedTokens: number;
  /** Runs after a waiting job was moved forward, so a free worker can take it at once. */
  onPrioritized?: () => void;
  now?: () => number;
}

export function createQueueHooks({ store, dailyEmbedTokens, onPrioritized, now = Date.now }: QueueHooksOptions): QueueHooks {
  // A busy database must not fail the request that asked; the next request asks again.
  const quietly = (work: () => void) => {
    try {
      work();
    } catch (error) {
      if (!isStoreBusy(error)) console.error('Could not update the job queue.', error);
    }
  };
  const summary = ({ queued, running, oldestWaitMs }: { queued: number; running: number; oldestWaitMs: number }) => ({
    queued,
    running,
    oldestWaitSeconds: Math.round(oldestWaitMs / 1000),
  });
  return {
    prioritize: (owner, name, number) =>
      quietly(() => {
        assertRequiredRepositoryFence();
        const bumped = store.bumpIndex(owner, name, number);
        assertRequiredRepositoryFence();
        if (bumped) onPrioritized?.();
      }),
    reindexStale: (owner, name, number) => {
      try {
        assertRequiredRepositoryFence();
        const stale = store.reindexStale(owner, name, number, now());
        assertRequiredRepositoryFence();
        if (!stale) return false;
        store.bumpIndex(owner, name, number);
        assertRequiredRepositoryFence();
        onPrioritized?.();
        return true;
      } catch (error) {
        if (!isStoreBusy(error)) console.error('Could not refresh the index job.', error);
        return true;
      }
    },
    requestEmbedding: (owner, name) => quietly(() => {
      assertRequiredRepositoryFence();
      store.requestEmbedding(owner, name, now());
      assertRequiredRepositoryFence();
    }),
    health: () => {
      const counts = store.queueCounts(now());
      return { index: summary(counts.index), embed: summary(counts.embed), embeddingTokens: { today: store.embedTokensToday(now()), dailyLimit: dailyEmbedTokens } };
    },
  };
}
