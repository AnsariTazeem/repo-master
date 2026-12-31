import { deepStrictEqual, notStrictEqual, strictEqual, throws } from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { findRepository } from '../src/server/repositories/catalog.ts';
import { openStore } from '../src/server/store/store.ts';

const request = { owner: 'acme', name: 'widgets', defaultBranch: 'main' };
const store = (context: { after(fn: () => void): void }) => {
  const opened = openStore(':memory:', []);
  context.after(() => opened.close());
  return opened;
};

test('queues one job on repeated same-branch submits and refuses a different tracked branch', (context) => {
  const db = store(context);
  const first = db.enqueueImport(request, 0);
  // Reusing the original job after moving the catalogue to next would
  // label main's eventual HEAD/history as next. Preserve the original job.
  throws(()=>db.enqueueImport({ ...request, branch: 'next' }, 1),{code:'conflict'});
  const again = db.enqueueImport({ ...request, branch: 'main' }, 5);
  strictEqual(first.created, true);
  strictEqual(again.created, false);
  strictEqual(again.jobId, first.jobId);
  const repository = findRepository(db, 'acme', 'widgets');
  strictEqual(repository?.status, 'queued');
  strictEqual(repository?.branch, 'main');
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

test('resumes an import after failed publication and finalization writes', (context) => {
  const dir = mkdtempSync(join(tmpdir(), 'repo-master-import-commit-'));
  const path = join(dir, 'store.db');
  const db = openStore(path, []);
  const writer = new DatabaseSync(path);
  context.after(() => {
    writer.close();
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const { repositoryId, jobId } = db.enqueueImport(request, 0);
  const expired = db.claimJob(0, 10)!;
  const job = db.claimJob(10, 10)!;
  const merge = { number: 1, url: 'https://github.com/acme/widgets/pull/1', before: 'a'.repeat(40), landed: 'b'.repeat(40) };
  strictEqual(db.publishImportedMerge(expired, merge, 10), undefined);
  strictEqual(db.writeImport(expired, () => db.setRepositoryStatus(repositoryId, 'ready')), false);
  writer.exec(`CREATE TRIGGER reject_index BEFORE INSERT ON import_jobs WHEN NEW.kind = 'index'
               BEGIN SELECT RAISE(ABORT, 'index enqueue interrupted'); END;`);
  throws(() => db.publishImportedMerge(job, merge, 10), /index enqueue interrupted/);
  deepStrictEqual([...db.mergeStatuses(repositoryId)], []);
  strictEqual(db.claimIndexJob(10, 10), undefined);
  writer.exec('DROP TRIGGER reject_index');
  strictEqual(db.publishImportedMerge(job, merge, 10)?.created, true);
  strictEqual(db.claimIndexJob(10, 10)?.number, 1);

  writer.exec(`CREATE TRIGGER reject_ready BEFORE UPDATE ON repositories WHEN NEW.status = 'ready'
               BEGIN SELECT RAISE(ABORT, 'repository update interrupted'); END;`);
  const cursor = { newest: { mergedAt: '2026-06-19T13:02:58Z', number: 1 }, exhausted: true };
  const finish = () => {
    db.saveImportCursor(repositoryId, job.branch, cursor);
    db.completeJob(job);
    db.setRepositoryStatus(repositoryId, 'ready');
  };
  throws(() => db.writeImport(job, finish), /repository update interrupted/);
  strictEqual(db.jobState(jobId)?.status, 'running');
  strictEqual(findRepository(db, 'acme', 'widgets')?.status, 'importing');
  strictEqual(db.importCursor(repositoryId, job.branch), undefined);
  writer.exec('DROP TRIGGER reject_ready');
  strictEqual(db.writeImport(job, finish), true);
  strictEqual(db.jobState(jobId)?.status, 'done');
  strictEqual(findRepository(db, 'acme', 'widgets')?.status, 'ready');
  deepStrictEqual(db.importCursor(repositoryId, job.branch), cursor);
});
