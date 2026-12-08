import { deepStrictEqual, notStrictEqual, strictEqual } from 'node:assert/strict';
import { test } from 'node:test';
import { findRepository } from '../src/server/repositories/catalog.ts';
import { openStore } from '../src/server/store/store.ts';

const request = { owner: 'acme', name: 'widgets', defaultBranch: 'main' };
const store = (context: { after(fn: () => void): void }) => {
  const opened = openStore(':memory:', []);
  context.after(() => opened.close());
  return opened;
};

test('queues a repository with one job and does not duplicate it on repeated submits', (context) => {
  const db = store(context);
  const first = db.enqueueImport(request, 0);
  const again = db.enqueueImport({ ...request, branch: 'next' }, 5);
  strictEqual(first.created, true);
  strictEqual(again.created, false);
  strictEqual(again.jobId, first.jobId);
  const repository = findRepository(db, 'acme', 'widgets');
  strictEqual(repository?.status, 'queued');
  strictEqual(repository?.branch, 'next');
  strictEqual(db.repositories().length, 1);
});

test('leases a job to one worker at a time and rejects writes from a stale attempt', (context) => {
  const db = store(context);
  const { jobId } = db.enqueueImport(request, 0);

  const job = db.claimJob(10, 1000)!;
  strictEqual(job.id, jobId);
  strictEqual(job.attempt, 1);
  strictEqual(job.branch, 'main');
  strictEqual(job.limit, 30);
  strictEqual(findRepository(db, 'acme', 'widgets')?.status, 'importing');
  strictEqual(db.claimJob(500, 1000), undefined);

  const taken = db.claimJob(1010, 1000)!;
  strictEqual(taken.id, jobId);
  strictEqual(taken.attempt, 2);
  notStrictEqual(taken.token, job.token);
  strictEqual(db.extendLease(job, 1100, 1000), false);
  strictEqual(db.completeJob(job), false);
  strictEqual(db.retryJob(job, 'late', 0), false);
  strictEqual(db.failJob(job, 'late'), false);
  strictEqual(db.extendLease(taken, 1100, 1000), true);
  strictEqual(db.claimJob(2000, 1000), undefined);
  strictEqual(db.completeJob(taken), true);
  strictEqual(db.jobState(jobId)?.status, 'done');
  strictEqual(db.claimJob(10_000, 1000), undefined);
});

test('requeues a retried job after its delay and keeps the reason', (context) => {
  const db = store(context);
  const { jobId } = db.enqueueImport(request, 0);
  const job = db.claimJob(0, 1000)!;
  strictEqual(db.retryJob(job, 'GitHub could not be reached.', 500), true);
  deepStrictEqual(db.jobState(jobId), { status: 'queued', attempts: 1, failureReason: 'GitHub could not be reached.' });
  strictEqual(db.claimJob(499, 1000), undefined);
  strictEqual(db.claimJob(500, 1000)?.attempt, 2);
});

test('fails a job whose lease keeps expiring after the attempt limit', (context) => {
  const db = store(context);
  const { jobId } = db.enqueueImport({ ...request, maxAttempts: 2 }, 0);
  db.claimJob(0, 10);
  db.claimJob(10, 10);
  strictEqual(db.claimJob(20, 10), undefined);
  strictEqual(db.jobState(jobId)?.status, 'failed');
  const repository = findRepository(db, 'acme', 'widgets');
  strictEqual(repository?.status, 'failed');
  strictEqual(repository?.failureReason, 'The import stopped responding too many times.');
});

test('a failed job allows a new import and a ready merge is never overwritten', (context) => {
  const db = store(context);
  const { repositoryId, jobId } = db.enqueueImport(request, 0);
  const job = db.claimJob(0, 1000)!;
  strictEqual(db.failJob(job, 'Not found on GitHub.'), true);
  db.setRepositoryStatus(repositoryId, 'failed', 'Not found on GitHub.');
  strictEqual(findRepository(db, 'acme', 'widgets')?.failureReason, 'Not found on GitHub.');

  const retry = db.enqueueImport(request, 1);
  strictEqual(retry.created, true);
  notStrictEqual(retry.jobId, jobId);
  strictEqual(findRepository(db, 'acme', 'widgets')?.failureReason, undefined);

  const merge = { number: 1, url: 'https://github.com/acme/widgets/pull/1', before: 'a'.repeat(40), landed: 'b'.repeat(40) };
  db.saveMerge(repositoryId, { ...merge, before: '', status: 'queued' });
  deepStrictEqual([...db.mergeStatuses(repositoryId)], [[1, 'queued']]);
  db.saveMerge(repositoryId, { ...merge, basis: 'squash', status: 'ready' });
  db.saveMerge(repositoryId, { ...merge, before: 'c'.repeat(40), status: 'failed', reason: 'later' });
  const [saved] = findRepository(db, 'acme', 'widgets')!.merges;
  strictEqual(saved.status, 'ready');
  strictEqual(saved.before, merge.before);
  strictEqual(saved.reason, undefined);
});
