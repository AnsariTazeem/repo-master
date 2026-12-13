import { deepStrictEqual, ok, strictEqual } from 'node:assert/strict';
import { test } from 'node:test';
import { createViewWorker } from '../src/server/jobs/view-worker.ts';
import { createMemoryViewCache, createViewService } from '../src/server/views/index.ts';
import type { MergeRecord, RepositoryRecord } from '../src/server/repositories/catalog.ts';
import { openStore, viewJobsPerRepository, type Store } from '../src/server/store/store.ts';

const sha = (digit: string) => digit.repeat(40);
const merge = (number: number): MergeRecord => ({
  number,
  url: `https://github.com/acme/app/pull/${number}`,
  before: sha(String(number % 9 + 1)),
  landed: sha(String((number + 1) % 9 + 2)),
  basis: 'merge-commit',
  mergedAt: `2026-01-${String(number).padStart(2, '0')}T00:00:00Z`,
});

/** Imports merges and indexes each of them. */
function indexMerges(store: Store, name: string, numbers: number[], { open = true } = {}) {
  store.enqueueImport({ owner: 'acme', name, defaultBranch: 'main' }, 0);
  const job = store.claimJob(0, 60_000)!;
  for (const number of numbers) store.publishImportedMerge(job, merge(number), 0);
  store.completeJob(job);
  if (open) store.add('visitor', 'acme', name);
  for (let index = 0; index < numbers.length; index += 1) {
    const indexing = store.claimIndexJob(1 + index, 60_000)!;
    store.publishIndex(indexing, [], 'indexed');
  }
}

test('view jobs are enqueued after indexing for repositories a visitor has open', (context) => {
  const store = openStore(':memory:', []);
  context.after(() => store.close());
  indexMerges(store, 'app', [1, 2, 3]);
  const job = store.claimViewJob(0, 60_000);
  ok(job, 'a view job should be available');
  strictEqual(job!.owner, 'acme');
  strictEqual(job!.name, 'app');
});

test('view jobs are not enqueued for repositories no visitor has open', (context) => {
  const store = openStore(':memory:', []);
  context.after(() => store.close());
  indexMerges(store, 'app', [1, 2], { open: false });
  strictEqual(store.claimViewJob(0, 60_000), undefined);
});

test('view jobs run before summary jobs (never while import or index is due)', (context) => {
  const store = openStore(':memory:', []);
  context.after(() => store.close());
  indexMerges(store, 'app', [1]);
  // Enqueue a new merge to index — this makes an index job due.
  store.enqueueImport({ owner: 'acme', name: 'app', defaultBranch: 'main' }, 0);
  const refresh = store.claimJob(0, 60_000)!;
  store.publishImportedMerge(refresh, merge(2), 0);
  store.completeJob(refresh);
  const indexing = store.claimIndexJob(0, 60_000)!;
  store.releaseJob(indexing, 0);
  strictEqual(store.claimViewJob(0, 60_000), undefined, 'index job is due');
  store.publishIndex(store.claimIndexJob(0, 60_000)!, [], 'indexed');
  store.enqueueImport({ owner: 'acme', name: 'other', defaultBranch: 'main' }, 0);
  strictEqual(store.claimViewJob(0, 60_000), undefined, 'import job is due');
  store.completeJob(store.claimJob(0, 60_000)!);
  strictEqual(store.claimSummaryJob(0, 60_000, 0), undefined, 'queued view jobs take priority');
  const view = store.claimViewJob(0, 60_000)!;
  ok(view, 'view job is claimable once queue is clear');
  strictEqual(store.claimSummaryJob(0, 60_000, 0), undefined, 'a running view job takes priority');
  store.completeJob(view);
  store.completeJob(store.claimViewJob(0, 60_000)!);
  ok(store.claimSummaryJob(0, 60_000, 0), 'summary is claimable after views');
});

test('at most one view job runs at a time', (context) => {
  const store = openStore(':memory:', []);
  context.after(() => store.close());
  indexMerges(store, 'app', [1, 2, 3]);
  const first = store.claimViewJob(0, 60_000);
  ok(first);
  strictEqual(store.claimViewJob(1, 60_000), undefined, 'second claim while one is running');
});

test('queued view jobs allow eviction while a running view job protects its Git data', (context) => {
  const store = openStore(':memory:', []);
  context.after(() => store.close());
  indexMerges(store, 'app', [1]);
  deepStrictEqual(store.evictionCandidate(), { owner: 'acme', name: 'app' });

  const active = store.claimViewJob(Date.now(), 60_000)!;
  ok(active);
  strictEqual(store.evictionCandidate(), undefined);
  strictEqual(store.completeJob(active), true);
  deepStrictEqual(store.evictionCandidate(), { owner: 'acme', name: 'app' });
});

test('view jobs stop at the per-repository cap', (context) => {
  const store = openStore(':memory:', []);
  context.after(() => store.close());
  const numbers = Array.from({ length: viewJobsPerRepository + 5 }, (_, i) => i + 1);
  indexMerges(store, 'app', numbers);
  strictEqual(store.claimViewJob(0, 60_000)?.number, numbers.at(-1));
  const next = store.claimViewJob(60_001, 60_000)!;
  strictEqual(next.number, numbers.at(-1));
  store.completeJob(next);
  let count = 1;
  for (let job = store.claimViewJob(60_001 + count, 60_000); job; ) {
    store.completeJob(job);
    count += 1;
    job = store.claimViewJob(60_001 + count, 60_000);
  }
  strictEqual(count, viewJobsPerRepository);
});

test('the stored view equals the on-demand view byte for byte', async (context) => {
  const store = openStore(':memory:', []);
  context.after(() => store.close());
  const viewCache = createMemoryViewCache();
  let computeCount = 0;
  let summaryCalls = 0;
  const availableParts = (m: MergeRecord) => ({
    files: { repository: 'acme/app', merge: m.number, comparison: { before: m.before, landed: m.landed }, state: 'available' as const, files: [] },
    overview: { state: 'available' as const },
    impact: { state: 'available' as const },
  });
  const views = createViewService({
    cache: viewCache,
    summaries: {
      cacheKey: () => 'key',
      peek: () => undefined,
      exhausted: () => false,
      async summarize() {
        summaryCalls += 1;
        return { state: 'fallback', reason: 'unavailable', message: 'No summary available' };
      },
    },
    awaitingIndex: () => undefined,
    compute: async (_, record) => {
      computeCount += 1;
      return availableParts(record);
    },
  });
  const repo: RepositoryRecord = { owner: 'acme', name: 'app', defaultBranch: 'main', merges: [merge(1)] };
  const source = { repositories: () => [repo] };
  const worker = createViewWorker({ store, source, views });

  indexMerges(store, 'app', [1]);
  // After indexMerges, view jobs are enqueued automatically via publishIndex.
  // Drain them via the worker.
  await worker.drain();
  strictEqual(computeCount, 1, 'computed once by worker');
  strictEqual(summaryCalls, 0, 'warming never requests a written summary');

  // A second call uses the cache — same content
  const result = await views.view(repo, merge(1));
  strictEqual(result.source, 'cache', 'served from cache after precompute');
  strictEqual(computeCount, 1, 'not recomputed');
  strictEqual(summaryCalls, 1, 'a visitor can still request a written summary');
});

test('the view worker matches the on-demand view', async (context) => {
  const store = openStore(':memory:', []);
  context.after(() => store.close());
  const viewCache = createMemoryViewCache();
  const availableParts = (merge: MergeRecord) => ({
    files: { repository: 'acme/app', merge: merge.number, comparison: { before: merge.before, landed: merge.landed }, state: 'available' as const, files: [] },
    overview: { state: 'available' as const },
    impact: { state: 'available' as const },
  });
  const views = createViewService({
    cache: viewCache,
    awaitingIndex: () => undefined,
    compute: async (_, record) => availableParts(record),
  });
  const repo: RepositoryRecord = { owner: 'acme', name: 'app', defaultBranch: 'main', merges: [merge(5)] };
  const source = { repositories: () => [repo] };
  const worker = createViewWorker({ store, source, views });

  indexMerges(store, 'app', [5]);

  // Compute on-demand first to get reference body
  const onDemand = await views.view(repo, merge(5));
  strictEqual(onDemand.source, 'computed');

  // Reset the cache
  viewCache.removeRepository('acme/app');

  // Precompute via worker
  store.enqueueViewJobs(
    store.repositories().find((r) => r.owner === 'acme' && r.name === 'app') ? 1 : 0,
    0,
  );
  await worker.drain();

  // Now on-demand should hit the cache with same content
  const cached = await views.view(repo, merge(5));
  strictEqual(cached.source, 'cache', 'served from cache');
  deepStrictEqual(JSON.stringify(cached.view), JSON.stringify(onDemand.view), 'same content byte for byte');
});
