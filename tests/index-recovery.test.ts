import { deepStrictEqual, ok, strictEqual } from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { createIndexWorker, defaultWorkerCount } from '../src/server/jobs/index-worker.ts';
import { findRepository } from '../src/server/repositories/catalog.ts';
import { openStore } from '../src/server/store/store.ts';
import { createMergeRepo } from './support/merge-repo.ts';

const util = 'export function helper() {\n  return 1;\n}\n';

function setup(context: TestContext, numbers: number[], path = ':memory:') {
  const repo = createMergeRepo(context, { 'util.ts': util }, { 'util.ts': util.replace('return 1;', 'return 2;') });
  const store = openStore(path, [repo.repository(numbers.map((number) => [number, 0, 1]))]);
  context.after(() => store.close());
  const { repositoryId } = store.enqueueImport({ owner: 'acme', name: 'app', defaultBranch: 'main' }, 0);
  return { repo, store, repositoryId };
}
const states = (store: ReturnType<typeof openStore>) => findRepository(store, 'acme', 'app')!.merges.map((merge) => merge.index?.status);

test('runs two index jobs at once by default', () => {
  strictEqual(defaultWorkerCount, 2);
});

test('takes over a job whose lease was left behind by a stopped process', async (context) => {
  const directory = mkdtempSync(join(tmpdir(), 'repo-master-stale-lease-'));
  context.after(() => rmSync(directory, { recursive: true, force: true }));
  const path = join(directory, 'store.db');
  const first = setup(context, [7, 8], path);
  first.store.enqueueIndex(first.repositoryId, 7, 0);
  first.store.enqueueIndex(first.repositoryId, 8, 0);
  // The process claims a job and stops before finishing it.
  strictEqual(first.store.claimIndexJob(1_000, 120_000)?.number, 7);

  const store = openStore(path, []);
  context.after(() => store.close());
  deepStrictEqual(states(store), ['indexing', 'inventory-ready']);
  // A third slot allows another merge from this repository while the first lease is still valid.
  const early = createIndexWorker({ store, gitRoot: first.repo.root, concurrency: 3, now: () => 2_000, log: () => {} });
  strictEqual(await early.runOnce(), true);
  deepStrictEqual(states(store), ['indexing', 'indexed']);
  strictEqual(await early.runOnce(), false);

  const later = createIndexWorker({ store, gitRoot: first.repo.root, now: () => 1_000 + 120_001, log: () => {} });
  strictEqual(await later.runOnce(), true);
  deepStrictEqual(states(store), ['indexed', 'indexed']);
});

test('a stale lease does not hold a visitor at its running limit', async (context) => {
  const repo = createMergeRepo(context, { 'util.ts': util }, { 'util.ts': util.replace('return 1;', 'return 2;') });
  const store = openStore(':memory:', []);
  context.after(() => store.close());
  store.enqueueImport({ owner: 'acme', name: 'app', defaultBranch: 'main', visitorId: 'visitor' }, 0);
  const importJob = store.claimJob(0, 60_000)!;
  for (const number of [7, 8]) {
    store.publishImportedMerge(importJob, { number, url: `https://github.com/acme/app/pull/${number}`, before: repo.commits[0], landed: repo.commits[1] }, 0);
  }
  // The visitor's first job was claimed by a process that then stopped; its lease runs until 2,000.
  strictEqual(store.claimIndexJob(1_000, 1_000)?.number, 7);
  const held = createIndexWorker({ store, gitRoot: repo.root, perVisitor: 1, now: () => 1_500, log: () => {} });
  strictEqual(await held.runOnce(), false);

  const recovered = createIndexWorker({ store, gitRoot: repo.root, perVisitor: 1, now: () => 500_000, log: () => {} });
  await recovered.drain();
  deepStrictEqual(states(store), ['indexed', 'indexed']);
});

test('restarts the claim loop when jobs are due and none has run for the watchdog time', async (context) => {
  const { repo, store, repositoryId } = setup(context, [7]);
  store.enqueueIndex(repositoryId, 7, 0);
  let time = 10_000;
  const lines: Array<Record<string, unknown>> = [];
  const worker = createIndexWorker({ store, gitRoot: repo.root, now: () => time, watchdogMs: 60_000, log: (line) => lines.push(line) });
  // The loop was never started, as if its timer had died.
  strictEqual(worker.watchdog(), false);
  time += 59_000;
  strictEqual(worker.watchdog(), false);
  deepStrictEqual(states(store), ['inventory-ready']);
  time += 1_000;
  strictEqual(worker.watchdog(), true);
  deepStrictEqual(states(store), ['indexing']);
  ok(lines.some((line) => line.event === 'index-watchdog-restart'));
  worker.stop();
  await worker.idle();
  deepStrictEqual(states(store), ['indexed']);
});

test('leaves the loop alone while a job is running or nothing is due', async (context) => {
  const { repo, store, repositoryId } = setup(context, [7, 8]);
  let time = 10_000;
  const worker = createIndexWorker({ store, gitRoot: repo.root, now: () => time, watchdogMs: 1_000, log: () => {} });
  strictEqual(worker.watchdog(), false);
  time += 5_000;
  strictEqual(worker.watchdog(), false);
  store.enqueueIndex(repositoryId, 7, 0);
  store.enqueueIndex(repositoryId, 8, 0);
  store.claimIndexJob(time, 120_000);
  time += 5_000;
  strictEqual(worker.watchdog(), false);
  time += 5_000;
  strictEqual(worker.watchdog(), false);
  await worker.idle();
});

test('logs one line when a job starts and one when it finishes or fails, with its duration', async (context) => {
  const { repo, store, repositoryId } = setup(context, [7]);
  store.enqueueIndex(repositoryId, 7, 0, 1);
  const lines: Array<Record<string, unknown>> = [];
  await createIndexWorker({ store, gitRoot: repo.root, log: (line) => lines.push(line) }).drain();
  deepStrictEqual(lines.map((line) => line.event), ['index-job-start', 'index-job-finish']);
  strictEqual(lines[1].repository, 'acme/app');
  strictEqual(lines[1].merge, 7);
  ok(typeof lines[1].durationMs === 'number');

  const other = setup(context, [7]);
  other.store.enqueueIndex(other.repositoryId, 7, 0, 1);
  const failures: Array<Record<string, unknown>> = [];
  await createIndexWorker({ store: other.store, gitRoot: join(tmpdir(), 'repo-master-missing-root'), log: (line) => failures.push(line) }).drain();
  deepStrictEqual(failures.map((line) => line.event), ['index-job-start', 'index-job-failed']);
  ok(String(failures[1].reason).length > 0);
  ok(typeof failures[1].durationMs === 'number');
});

test('merges that share a revision reuse its snapshot', async (context) => {
  const { repo, store, repositoryId } = setup(context, [7, 8]);
  store.enqueueIndex(repositoryId, 7, 0);
  store.enqueueIndex(repositoryId, 8, 0);
  const publish = store.graph.publishSnapshot.bind(store.graph);
  let published = 0;
  store.graph.publishSnapshot = (input) => {
    published += 1;
    return publish(input);
  };
  await createIndexWorker({ store, gitRoot: repo.root, concurrency: 1, log: () => {} }).drain();
  deepStrictEqual(states(store), ['indexed', 'indexed']);
  strictEqual(published, 2);
});

test('merges that share a revision and run together build it once', async (context) => {
  const { repo, store, repositoryId } = setup(context, [7, 8]);
  store.enqueueIndex(repositoryId, 7, 0);
  store.enqueueIndex(repositoryId, 8, 0);
  const worker = createIndexWorker({ store, gitRoot: repo.root, concurrency: 3, log: () => {} });
  worker.pump();
  deepStrictEqual(states(store), ['indexing', 'indexing']);
  await worker.idle();
  deepStrictEqual(states(store), ['indexed', 'indexed']);
});
