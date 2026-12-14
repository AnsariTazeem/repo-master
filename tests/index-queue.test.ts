import { deepStrictEqual, ok, strictEqual } from 'node:assert/strict';
import { test } from 'node:test';
import type { MergeRecord } from '../src/server/repositories/catalog.ts';
import { openStore, upfrontIndexCount, type Store } from '../src/server/store/store.ts';

const sha = (digit: string) => digit.repeat(40);
const merge = (number: number): MergeRecord => ({
  number,
  url: `https://github.com/acme/app/pull/${number}`,
  before: sha('b'),
  landed: sha('c'),
  basis: 'merge-commit',
  mergedAt: `2026-01-${String(number).padStart(2, '0')}T00:00:00Z`,
});

/** Imports merges through a leased import job, the way the importer publishes them. */
function importMerges(store: Store, owner: string, numbers: number[], visitorId?: string) {
  store.enqueueImport({ owner, name: 'app', defaultBranch: 'main', visitorId }, 0);
  const job = store.claimJob(0, 60_000)!;
  for (const number of numbers) store.publishImportedMerge(job, merge(number), 0);
  return job;
}
const claimNumbers = (store: Store, count: number, now = 1) =>
  Array.from({ length: count }, (_, step) => {
    const job = store.claimIndexJob(now + step, 60_000);
    return job ? `${job.owner}#${job.number}` : undefined;
  });

test('takes turns between repositories so a large one cannot hold the queue', (context) => {
  const store = openStore(':memory:', []);
  context.after(() => store.close());
  importMerges(store, 'big', [9, 8, 7, 6, 5]);
  importMerges(store, 'small', [3, 2]);
  deepStrictEqual(claimNumbers(store, 7), ['big#9', 'small#3', 'big#8', 'small#2', 'big#7', 'big#6', 'big#5']);
});

test('takes turns between repositories of different visitors, newest merge first within each', (context) => {
  const store = openStore(':memory:', []);
  context.after(() => store.close());
  importMerges(store, 'one', [4, 3], 'visitor-a');
  importMerges(store, 'two', [4, 3], 'visitor-b');
  deepStrictEqual(claimNumbers(store, 4), ['one#4', 'two#4', 'one#3', 'two#3']);
});

test('indexes the newest merges up front and leaves the rest until the queue is idle', (context) => {
  const store = openStore(':memory:', []);
  context.after(() => store.close());
  const numbers = Array.from({ length: upfrontIndexCount + 3 }, (_, index) => 20 - index);
  importMerges(store, 'big', numbers);
  importMerges(store, 'small', [2, 1]);
  const order = claimNumbers(store, numbers.length + 2);
  deepStrictEqual(order.slice(0, upfrontIndexCount + 2).sort(), [...numbers.slice(0, upfrontIndexCount).map((n) => `big#${n}`), 'small#1', 'small#2'].sort());
  deepStrictEqual(order.slice(upfrontIndexCount + 2), numbers.slice(upfrontIndexCount).map((n) => `big#${n}`));
});

test('moves a merge that was opened to the front of the queue', (context) => {
  const store = openStore(':memory:', []);
  context.after(() => store.close());
  importMerges(store, 'big', [9, 8, 7]);
  importMerges(store, 'small', [3]);
  strictEqual(store.bumpIndex('big', 'app', 7), true);
  strictEqual(store.bumpIndex('big', 'app', 99), false);
  deepStrictEqual(claimNumbers(store, 4), ['big#7', 'small#3', 'big#9', 'big#8']);
  strictEqual(store.bumpIndex('big', 'app', 7), false);
});

test('a repository cannot take a second slot even when its next merge was opened', (context) => {
  const store = openStore(':memory:', []);
  context.after(() => store.close());
  importMerges(store, 'first', [9, 8], 'visitor');
  // The same visitor switches repositories while the first index is still running.
  importMerges(store, 'second', [3], 'visitor');
  const caps = { perVisitor: 1, perRepository: 1 };

  const first = store.claimIndexJob(1, 60_000, caps)!;
  strictEqual(first.number, 9);
  store.bumpIndex('second', 'app', 3);
  store.bumpIndex('first', 'app', 8);

  strictEqual(store.claimIndexJob(2, 60_000, caps)?.number, 3);
  strictEqual(store.claimIndexJob(3, 60_000, caps), undefined);
  store.publishIndex(first, [], 'indexed');
  strictEqual(store.claimIndexJob(4, 60_000, caps)?.number, 8);
});

test('uses eligible idle jobs when all ordinary jobs are at the visitor limit', (context) => {
  const store = openStore(':memory:', []);
  context.after(() => store.close());
  importMerges(store, 'first', [9, 8], 'visitor');
  importMerges(store, 'second', [7, 6, 5, 4, 3, 2], 'another-visitor');
  const first = store.claimIndexJob(1, 60_000)!;
  strictEqual(first.number, 9);

  for (let number = 7; number >= 3; number--) {
    const ordinary = store.claimIndexJob(2, 60_000, { perVisitor: 1 })!;
    strictEqual(ordinary.number, number);
    store.publishIndex(ordinary, [], 'indexed');
  }
  strictEqual(store.claimIndexJob(3, 60_000, { perVisitor: 1 })?.number, 2);
});

test('another repository can use the available slot when the first has an expired job to reclaim', (context) => {
  const store = openStore(':memory:', []);
  context.after(() => store.close());
  importMerges(store, 'first', [9, 8]);
  importMerges(store, 'second', [3]);

  const expired = store.claimIndexJob(1, 1)!;
  store.bumpIndex('first', 'app', 8);
  const active = store.claimIndexJob(1, 60_000)!;
  strictEqual(expired.number, 9);
  strictEqual(active.number, 8);

  strictEqual(store.claimIndexJob(3, 60_000, { perRepository: 1 })?.number, 3);
  store.publishIndex(active, [], 'indexed');
  const reclaimed = store.claimIndexJob(4, 60_000, { perRepository: 1 });
  strictEqual(reclaimed?.number, 9);
  strictEqual(reclaimed?.attempt, 2);
});

test('serves the merge asked about last first when several are opened', (context) => {
  const store = openStore(':memory:', []);
  context.after(() => store.close());
  importMerges(store, 'big', [9, 8, 7, 6, 5, 4, 3]);
  store.bumpIndex('big', 'app', 3);
  store.bumpIndex('big', 'app', 4);
  deepStrictEqual(claimNumbers(store, 3), ['big#4', 'big#3', 'big#9']);
});

test('reports queue length, running count and the age of the oldest due job', (context) => {
  const store = openStore(':memory:', []);
  context.after(() => store.close());
  importMerges(store, 'big', [3, 2, 1]);
  store.claimIndexJob(100, 60_000);
  deepStrictEqual(store.queueCounts(5_000).index, { queued: 2, due: 2, running: 1, oldestWaitMs: 5_000 });
  deepStrictEqual(store.queueCounts(5_000).embed, { queued: 0, due: 0, running: 0, oldestWaitMs: 0 });
});

test('counts embedding tokens per UTC day', (context) => {
  const store = openStore(':memory:', []);
  context.after(() => store.close());
  const evening = Date.parse('2026-03-01T23:59:00Z');
  store.addEmbedTokens(120, evening);
  store.addEmbedTokens(30, evening);
  strictEqual(store.embedTokensToday(evening), 150);
  strictEqual(store.embedTokensToday(evening + 120_000), 0);
});

test('queues embedding only for a repository that was asked about, newest merge first', (context) => {
  const store = openStore(':memory:', []);
  context.after(() => store.close());
  importMerges(store, 'big', [3, 2, 1]);
  for (const job of [1, 2, 3].map(() => store.claimIndexJob(1, 60_000)!)) store.publishIndex(job, [], 'indexed');
  strictEqual(store.claimEmbedJob(2, 60_000), undefined);
  strictEqual(store.requestEmbedding('big', 'app', 2, 2), 2);
  strictEqual(store.requestEmbedding('big', 'app', 2, 2), 0);
  deepStrictEqual([store.claimEmbedJob(3, 60_000)?.number, store.claimEmbedJob(3, 60_000)?.number, store.claimEmbedJob(3, 60_000)?.number], [3, 2, undefined]);
});

test('an index job that is due keeps embedding jobs waiting', (context) => {
  const store = openStore(':memory:', []);
  context.after(() => store.close());
  importMerges(store, 'big', [3, 2]);
  const first = store.claimIndexJob(1, 60_000)!;
  store.publishIndex(first, [], 'indexed');
  store.requestEmbedding('big', 'app', 2);
  ok(store.indexDue(3));
  strictEqual(store.claimEmbedJob(3, 60_000), undefined);
  store.publishIndex(store.claimIndexJob(3, 60_000)!, [], 'indexed');
  strictEqual(store.claimEmbedJob(4, 60_000)?.number, 3);
});

test('an embedding job waits for its merge to be indexed and never blocks eviction', (context) => {
  const store = openStore(':memory:', []);
  context.after(() => store.close());
  store.completeJob(importMerges(store, 'big', [1]));
  store.requestEmbedding('big', 'app', 2);
  strictEqual(store.claimEmbedJob(2, 60_000), undefined);
  store.publishIndex(store.claimIndexJob(2, 60_000)!, [], 'indexed');
  ok(store.claimEmbedJob(6, 60_000));
  deepStrictEqual(store.evictionCandidate(), { owner: 'big', name: 'app' });
});
