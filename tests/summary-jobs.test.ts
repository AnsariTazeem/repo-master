import { deepStrictEqual, strictEqual } from 'node:assert/strict';
import { test } from 'node:test';
import { createSummaryWorker } from '../src/server/jobs/index.ts';
import type { MergeRecord } from '../src/server/repositories/catalog.ts';
import { openStore, summaryMergeCount, type Store } from '../src/server/store/store.ts';

const sha = (digit: string) => digit.repeat(40);
const merge = (number: number): MergeRecord => ({
  number,
  url: `https://github.com/acme/app/pull/${number}`,
  before: sha('b'),
  landed: sha('c'),
  basis: 'merge-commit',
  mergedAt: `2026-01-${String(number).padStart(2, '0')}T00:00:00Z`,
});
const day = Date.parse('2026-02-01T12:00:00Z');

function completeViewJobs(store: Store) {
  for (let job = store.claimViewJob(day, 60_000); job; job = store.claimViewJob(day, 60_000)) store.completeJob(job);
}

/** Imports merges and indexes each of them, the way the workers finish them. */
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
  completeViewJobs(store);
}
const claimAll = (store: Store, cap = 100) => {
  const numbers: number[] = [];
  for (let job = store.claimSummaryJob(day, 60_000, cap); job; job = store.claimSummaryJob(day, 60_000, cap)) numbers.push(job.number);
  return numbers;
};

test('queues summaries for the newest merges of a repository a visitor has open, newest first', (context) => {
  const store = openStore(':memory:', []);
  context.after(() => store.close());
  indexMerges(store, 'app', [1, 2, 3, 4, 5, 6, 7, 8]);
  strictEqual(summaryMergeCount, 5);
  const claimed = claimAll(store);
  deepStrictEqual(claimed.sort((a, b) => b - a), [8, 7, 6, 5, 4]);
});

test('queues nothing for a repository no visitor has open', (context) => {
  const store = openStore(':memory:', []);
  context.after(() => store.close());
  indexMerges(store, 'app', [1, 2, 3], { open: false });
  deepStrictEqual(claimAll(store), []);
});

test('summary jobs never outrank an index or import job', (context) => {
  const store = openStore(':memory:', []);
  context.after(() => store.close());
  indexMerges(store, 'app', [1]);
  store.enqueueImport({ owner: 'acme', name: 'app', defaultBranch: 'main' }, 0);
  const refresh = store.claimJob(0, 60_000)!;
  store.publishImportedMerge(refresh, merge(2), 0);
  store.completeJob(refresh);
  
  const index = store.claimIndexJob(day, 60_000)!;
  strictEqual(index.number, 2);
  store.releaseJob(index, 0);
  strictEqual(store.claimSummaryJob(day, 60_000, 10), undefined, 'an index job is due');
  store.publishIndex(store.claimIndexJob(day, 60_000)!, [], 'indexed');
  store.enqueueImport({ owner: 'acme', name: 'other', defaultBranch: 'main' }, 0);
  strictEqual(store.claimSummaryJob(day, 60_000, 10), undefined, 'an import job is due');
  store.completeJob(store.claimJob(day, 60_000)!);
  strictEqual(store.claimSummaryJob(day, 60_000, 10), undefined, 'a view job is due');
  completeViewJobs(store);
  strictEqual(store.claimSummaryJob(day, 60_000, 10)?.number, 2);
});

test('a repository stops at its daily number of summaries', (context) => {
  const store = openStore(':memory:', []);
  context.after(() => store.close());
  indexMerges(store, 'app', [1, 2, 3]);
  strictEqual(claimAll(store, 2).length, 2);
});

test('the worker claims nothing once the daily budget is spent, and holds a refused job until the next day', async (context) => {
  const store = openStore(':memory:', []);
  context.after(() => store.close());
  indexMerges(store, 'app', [1, 2]);
  let spent = true;
  const written: number[] = [];
  const worker = createSummaryWorker({
    store,
    exhausted: () => spent,
    perRepositoryDaily: 10,
    now: () => day,
    log: () => undefined,
    write: async ({ number }) => {
      written.push(number);
      return number === 2 ? 'budget' : 'written';
    },
  });
  strictEqual(await worker.runOnce(), false);
  deepStrictEqual(written, []);
  spent = false;
  strictEqual(await worker.runOnce(), true);
  await worker.drain();
  deepStrictEqual(written, [2, 1]);
  strictEqual(store.claimSummaryJob(day, 60_000, 10), undefined);
  strictEqual(store.claimSummaryJob(day + 24 * 60 * 60 * 1000, 60_000, 10)?.number, 2);
});
