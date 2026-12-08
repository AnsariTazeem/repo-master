import { deepStrictEqual, strictEqual } from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { PublishInput } from '../src/server/indexing/graph-store.ts';
import { findRepository, type RepositoryRecord } from '../src/server/repositories/catalog.ts';
import { openStore } from '../src/server/store/store.ts';

const seed: RepositoryRecord[] = [
  {
    owner: 'acme',
    name: 'widgets',
    defaultBranch: 'main',
    merges: [{ number: 7, url: 'https://github.com/acme/widgets/pull/7', before: 'b'.repeat(40), landed: 'c'.repeat(40), basis: 'merge-commit' }],
  },
];
const snapshot = (commit: string): PublishInput => ({
  repository: 'acme/widgets',
  commit,
  facts: { nodes: [], edges: [], gaps: [] },
  coverage: { directories: [], fileBudget: 1, fileCount: 0, sourceFileCount: 0, omittedFiles: 0, unresolvedCount: 0, externalCount: 0, outOfScopeCount: 0, gapCount: 0 },
  durationMs: 1,
});
const open = (context: { after(fn: () => void): void }) => {
  const db = openStore(':memory:', seed);
  context.after(() => db.close());
  const { repositoryId } = db.enqueueImport({ owner: 'acme', name: 'widgets', defaultBranch: 'main' }, 0);
  return { db, repositoryId };
};
const indexOf = (db: ReturnType<typeof openStore>) => findRepository(db, 'acme', 'widgets')?.merges[0].index;

test('queues one indexing job per merge and shows the merge as inventory ready', (context) => {
  const { db, repositoryId } = open(context);
  strictEqual(indexOf(db), undefined);
  const first = db.enqueueIndex(repositoryId, 7, 0);
  const again = db.enqueueIndex(repositoryId, 7, 1);
  strictEqual(first.created, true);
  strictEqual(again.created, false);
  strictEqual(again.jobId, first.jobId);
  deepStrictEqual(indexOf(db), { status: 'inventory-ready' });
});

test('keeps indexing jobs apart from import jobs', (context) => {
  const { db, repositoryId } = open(context);
  db.enqueueIndex(repositoryId, 7, 0);
  const importJob = db.claimJob(0, 1000)!;
  strictEqual(importJob.owner, 'acme');
  strictEqual(db.claimJob(0, 1000), undefined);
  const job = db.claimIndexJob(0, 1000)!;
  strictEqual(job.number, 7);
  strictEqual(job.before, 'b'.repeat(40));
  strictEqual(job.landed, 'c'.repeat(40));
});

test('leases an indexing job and hands an expired lease to a new attempt', (context) => {
  const { db, repositoryId } = open(context);
  db.enqueueIndex(repositoryId, 7, 0);
  const first = db.claimIndexJob(10, 1000)!;
  strictEqual(first.attempt, 1);
  strictEqual(indexOf(db)?.status, 'indexing');
  strictEqual(db.claimIndexJob(500, 1000), undefined);
  strictEqual(db.setIndexProgress(first, 1, 4), true);
  deepStrictEqual(indexOf(db), { status: 'indexing', progress: { done: 1, total: 4 } });

  const second = db.claimIndexJob(1010, 1000)!;
  strictEqual(second.id, first.id);
  strictEqual(second.attempt, 2);
  strictEqual(db.extendLease(first, 1100, 1000), false);
  strictEqual(db.setIndexProgress(first, 2, 4), false);
});

test('retries with the failure reason, then fails when attempts run out', (context) => {
  const { db, repositoryId } = open(context);
  db.enqueueIndex(repositoryId, 7, 0, 2);
  const first = db.claimIndexJob(0, 1000)!;
  strictEqual(db.retryJob(first, 'The files could not be fetched.', 100), true);
  deepStrictEqual(indexOf(db), { status: 'inventory-ready' });
  strictEqual(db.claimIndexJob(99, 1000), undefined);
  const second = db.claimIndexJob(100, 1000)!;
  strictEqual(second.attempt, 2);
  strictEqual(db.failJob(second, 'The files could not be fetched.'), true);
  deepStrictEqual(indexOf(db), { status: 'failed', reason: 'The files could not be fetched.' });
  strictEqual(db.claimIndexJob(10_000, 1000), undefined);
});

test('fails a job whose lease expired after its last attempt', (context) => {
  const { db, repositoryId } = open(context);
  db.enqueueIndex(repositoryId, 7, 0, 1);
  db.claimIndexJob(0, 1000)!;
  strictEqual(db.claimIndexJob(1000, 1000), undefined);
  strictEqual(indexOf(db)?.status, 'failed');
  strictEqual(indexOf(db)?.reason, 'Indexing stopped responding too many times.');
});

test('publishes both snapshots and finishes the job together', (context) => {
  const { db, repositoryId } = open(context);
  db.enqueueIndex(repositoryId, 7, 0);
  const job = db.claimIndexJob(0, 1000)!;
  strictEqual(db.publishIndex(job, [snapshot(job.before), snapshot(job.landed)], 'indexed'), true);
  strictEqual(db.graph.findSnapshot({ repository: 'acme/widgets', commit: job.before }) !== undefined, true);
  strictEqual(db.graph.findSnapshot({ repository: 'acme/widgets', commit: job.landed }) !== undefined, true);
  deepStrictEqual(indexOf(db), { status: 'indexed' });
  strictEqual(db.enqueueIndex(repositoryId, 7, 5).created, false);
});

test('a superseded attempt cannot publish', (context) => {
  const { db, repositoryId } = open(context);
  db.enqueueIndex(repositoryId, 7, 0);
  const stale = db.claimIndexJob(0, 1000)!;
  const current = db.claimIndexJob(1000, 1000)!;
  strictEqual(db.publishIndex(stale, [snapshot(stale.before), snapshot(stale.landed)], 'indexed'), false);
  strictEqual(db.graph.findSnapshot({ repository: 'acme/widgets', commit: stale.landed }), undefined);
  strictEqual(indexOf(db)?.status, 'indexing');
  strictEqual(db.publishIndex(current, [snapshot(current.landed)], 'partial'), true);
  strictEqual(indexOf(db)?.status, 'partial');
});

test('a restarted store resumes queued and abandoned jobs', (context) => {
  const directory = mkdtempSync(join(tmpdir(), 'index-jobs-'));
  context.after(() => rmSync(directory, { recursive: true, force: true }));
  const path = join(directory, 'store.db');
  const first = openStore(path, seed);
  const { repositoryId } = first.enqueueImport({ owner: 'acme', name: 'widgets', defaultBranch: 'main' }, 0);
  first.enqueueIndex(repositoryId, 7, 0);
  const abandoned = first.claimIndexJob(0, 1000)!;
  first.close();

  const second = openStore(path, seed);
  context.after(() => second.close());
  strictEqual(second.claimIndexJob(500, 1000), undefined);
  const resumed = second.claimIndexJob(1000, 1000)!;
  strictEqual(resumed.id, abandoned.id);
  strictEqual(resumed.attempt, 2);
});
