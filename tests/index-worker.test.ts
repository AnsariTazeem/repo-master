import { deepStrictEqual, ok, strictEqual } from 'node:assert/strict';
import { cpSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { backup, DatabaseSync } from 'node:sqlite';
import { test, type TestContext } from 'node:test';
import { createGithubClient } from '../src/server/repositories/github.ts';
import { createImporter } from '../src/server/jobs/importer.ts';
import { createIndexWorker, workerCount } from '../src/server/jobs/index-worker.ts';
import { findRepository, type RepositoryRecord } from '../src/server/repositories/catalog.ts';
import { isUsable } from '../src/server/merges/resolve.ts';
import { openStore, type Store } from '../src/server/store/store.ts';
import { createLandingRemote } from './support/landing-fixture.ts';
import { createMergeRepo } from './support/merge-repo.ts';
import { mockGithubFetch } from './support/mock-github.ts';

const util = 'export function helper() {\n  return 1;\n}\n';
const user = "import { helper } from './util';\nexport function card() {\n  return helper();\n}\n";

function merges(context: TestContext, numbers = [7]) {
  const repo = createMergeRepo(context, { 'util.ts': util, 'card.ts': user }, { 'util.ts': util.replace('return 1;', 'return 2;') });
  const catalog: RepositoryRecord[] = [repo.repository(numbers.map((number) => [number, 0, 1]))];
  const store = openStore(':memory:', catalog);
  context.after(() => store.close());
  const { repositoryId } = store.enqueueImport({ owner: 'acme', name: 'app', defaultBranch: 'main' }, 0);
  return { ...repo, store, repositoryId };
}
const states = (store: Store) => findRepository(store, 'acme', 'app')!.merges.map((merge) => merge.index?.status);

test('queues indexing for every merge an import makes usable', async (context) => {
  const remote = createLandingRemote();
  const work = mkdtempSync(join(tmpdir(), 'repo-master-index-import-'));
  const store = openStore(':memory:', []);
  context.after(() => {
    store.close();
    remote.cleanup();
    rmSync(work, { recursive: true, force: true });
  });
  const routes = {
    '/repos/acme/widgets': { name: 'widgets', private: false, default_branch: 'main', owner: { login: 'acme' } },
    '/repos/acme/widgets/pulls?state=closed&base=main&sort=updated&direction=desc&per_page=10&page=1': Object.values(remote.pulls).map(
      (pull) => ({ number: pull.number, merged_at: `2026-02-0${pull.number}T00:00:00Z` }),
    ),
    ...remote.routes('acme', 'widgets'),
  };
  let queued = 0;
  const importer = createImporter({
    store,
    github: createGithubClient({ fetch: mockGithubFetch(routes).fetch }),
    gitRoot: work,
    remoteUrl: () => remote.path,
    onIndexQueued: () => (queued += 1),
  });
  store.enqueueImport({ owner: 'acme', name: 'widgets', defaultBranch: 'main' }, Date.now());
  await importer.drain();

  const imported = findRepository(store, 'acme', 'widgets')!.merges;
  const usable = imported.filter(isUsable);
  ok(usable.length > 0);
  deepStrictEqual(usable.map((merge) => merge.index?.status), usable.map(() => 'inventory-ready'));
  deepStrictEqual(imported.filter((merge) => !isUsable(merge)).map((merge) => merge.index), imported.filter((merge) => !isUsable(merge)).map(() => undefined));
  strictEqual(queued, usable.length);

  await importer.drain();
  strictEqual(queued, usable.length);
});

test('indexes both revisions of a merge and publishes them with the finished status', async (context) => {
  const { store, gitRoot, before, landed, repositoryId } = withRoot(merges(context));
  const worker = createIndexWorker({ store, gitRoot });
  store.enqueueIndex(repositoryId, 7, 0);
  deepStrictEqual(states(store), ['inventory-ready']);
  strictEqual(await worker.runOnce(), true);
  deepStrictEqual(states(store), ['indexed']);
  ok(store.graph.findSnapshot({ repository: 'acme/app', commit: before }));
  ok(store.graph.findSnapshot({ repository: 'acme/app', commit: landed }));
  strictEqual(await worker.runOnce(), false);
});

function withRoot<T extends { root: string; commits: string[] }>(value: T) {
  return { ...value, gitRoot: value.root, before: value.commits[0], landed: value.commits[1] };
}

test('retries a failed attempt, then fails the merge with a reason', async (context) => {
  const { store, repositoryId } = merges(context);
  let time = 1000;
  const worker = createIndexWorker({ store, gitRoot: join(tmpdir(), 'repo-master-missing-root'), retryDelayMs: 10, now: () => time });
  store.enqueueIndex(repositoryId, 7, 0, 2);
  strictEqual(await worker.runOnce(), true);
  deepStrictEqual(states(store), ['inventory-ready']);
  strictEqual(await worker.runOnce(), false);
  time += 10;
  strictEqual(await worker.runOnce(), true);
  const merge = findRepository(store, 'acme', 'app')!.merges[0];
  strictEqual(merge.index?.status, 'failed');
  strictEqual(merge.index?.reason, 'The merge could not be indexed from the local Git data.');
  strictEqual(await worker.runOnce(), false);
});

test('fails an attempt that runs past the time allowed', async (context) => {
  const { store, repositoryId, root } = merges(context);
  const worker = createIndexWorker({ store, gitRoot: root, jobTimeoutMs: 1 });
  store.enqueueIndex(repositoryId, 7, 0, 1);
  await worker.runOnce();
  await worker.idle();
  const merge = findRepository(store, 'acme', 'app')!.merges[0];
  strictEqual(merge.index?.status, 'failed');
  strictEqual(merge.index?.reason, 'Indexing took longer than the time allowed.');
});

test('a worker whose attempt was taken over publishes nothing', async (context) => {
  const { store, repositoryId, root, landed } = withRoot(merges(context));
  store.enqueueIndex(repositoryId, 7, 0);
  const stolen: Store = {
    ...store,
    publishIndex(job, snapshots, outcome) {
      ok(store.claimIndexJob(1_000_000, 1000), 'another worker takes the expired lease');
      return store.publishIndex(job, snapshots, outcome);
    },
  };
  const worker = createIndexWorker({ store: stolen, gitRoot: root, leaseMs: 1000, now: () => 0 });
  await worker.runOnce();
  strictEqual(store.graph.findSnapshot({ repository: 'acme/app', commit: landed }), undefined);
  deepStrictEqual(states(store), ['indexing']);
});

test('runs no more jobs at once than the concurrency setting', async (context) => {
  const { store, root } = merges(context, [1, 2, 3]);
  for (const number of [1, 2, 3]) store.enqueueIndex(store.enqueueImport({ owner: 'acme', name: 'app', defaultBranch: 'main' }, 0).repositoryId, number, 0);
  const one = createIndexWorker({ store, gitRoot: root, concurrency: 1 });
  one.pump();
  deepStrictEqual(states(store), ['indexing', 'inventory-ready', 'inventory-ready']);
  await one.idle();
  const two = createIndexWorker({ store, gitRoot: root, concurrency: 2 });
  two.pump();
  strictEqual(states(store).filter((state) => state === 'indexed').length >= 1, true);
  await two.idle();
  await two.drain();
  deepStrictEqual(states(store), ['indexed', 'indexed', 'indexed']);
});

test('queued jobs survive a restart and run once the worker starts again', async (context) => {
  const repo = createMergeRepo(context, { 'util.ts': util }, { 'util.ts': util.replace('return 1;', 'return 2;') });
  const directory = mkdtempSync(join(tmpdir(), 'repo-master-restart-'));
  context.after(() => rmSync(directory, { recursive: true, force: true }));
  const path = join(directory, 'store.db');
  const catalog = [repo.repository([[7, 0, 1]])];
  const first = openStore(path, catalog);
  first.enqueueIndex(first.enqueueImport({ owner: 'acme', name: 'app', defaultBranch: 'main' }, 0).repositoryId, 7, 0);
  first.close();

  const second = openStore(path, catalog);
  context.after(() => second.close());
  deepStrictEqual(states(second), ['inventory-ready']);
  const worker = createIndexWorker({ store: second, gitRoot: repo.root });
  await worker.drain();
  deepStrictEqual(states(second), ['indexed']);
});

test('a competing SQLite writer does not consume an indexing attempt', async (context) => {
  const repo = createMergeRepo(context, { 'util.ts': util }, { 'util.ts': util.replace('return 1;', 'return 2;') });
  const directory = mkdtempSync(join(tmpdir(), 'repo-master-writer-'));
  const path = join(directory, 'store.db');
  const store = openStore(path, [repo.repository([[7, 0, 1]])]);
  const otherWriter = new DatabaseSync(path);
  context.after(() => {
    otherWriter.close();
    store.close();
    rmSync(directory, { recursive: true, force: true });
  });
  const { repositoryId } = store.enqueueImport({ owner: 'acme', name: 'app', defaultBranch: 'main' }, 0);
  const { jobId } = store.enqueueIndex(repositoryId, 7, 0);
  const worker = createIndexWorker({ store, gitRoot: repo.root });
  otherWriter.exec('BEGIN IMMEDIATE');
  strictEqual(await worker.runOnce(), false);
  otherWriter.exec('ROLLBACK');
  strictEqual(store.jobState(jobId)?.attempts, 0);
  strictEqual(await worker.runOnce(), true);
  strictEqual(store.jobState(jobId)?.attempts, 1);
  deepStrictEqual(states(store), ['indexed']);
});

test('a transient lock after claiming does not spend the final indexing attempt', async (context) => {
  const repo = createMergeRepo(context, { 'util.ts': util }, { 'util.ts': util.replace('return 1;', 'return 2;') });
  const directory = mkdtempSync(join(tmpdir(), 'repo-master-running-writer-'));
  const path = join(directory, 'store.db');
  const store = openStore(path, [repo.repository([[7, 0, 1]])]);
  const otherWriter = new DatabaseSync(path);
  context.after(() => {
    otherWriter.close();
    store.close();
    rmSync(directory, { recursive: true, force: true });
  });
  const { repositoryId } = store.enqueueImport({ owner: 'acme', name: 'app', defaultBranch: 'main' }, 0);
  const { jobId } = store.enqueueIndex(repositoryId, 7, 0, 1);
  let time = 0;
  const worker = createIndexWorker({
    store: {
      ...store,
      claimIndexJob(now, leaseMs) {
        const job = store.claimIndexJob(now, leaseMs);
        if (job && time === 0) {
          otherWriter.exec('BEGIN IMMEDIATE');
          setTimeout(() => otherWriter.exec('ROLLBACK'), 2_100);
        }
        return job;
      },
    },
    gitRoot: repo.root,
    now: () => time,
    retryDelayMs: 100,
  });
  strictEqual(await worker.runOnce(), true);
  deepStrictEqual(store.jobState(jobId), { status: 'queued', attempts: 0 });
  time += 100;
  strictEqual(await worker.runOnce(), true);
  strictEqual(store.jobState(jobId)?.attempts, 1);
  deepStrictEqual(states(store), ['indexed']);
});

test('a SQLite backup and Git copy recover an expired indexing attempt', async (context) => {
  const repo = createMergeRepo(context, { 'util.ts': util }, { 'util.ts': util.replace('return 1;', 'return 2;') });
  const directory = mkdtempSync(join(tmpdir(), 'repo-master-restore-'));
  context.after(() => rmSync(directory, { recursive: true, force: true }));
  const path = join(directory, 'source.db');
  const restoredPath = join(directory, 'restored.db');
  const store = openStore(path, [repo.repository([[7, 0, 1]])]);
  try {
    const { repositoryId } = store.enqueueImport({ owner: 'acme', name: 'app', defaultBranch: 'main' }, 0);
    const { jobId } = store.enqueueIndex(repositoryId, 7, 0);
    const abandoned = store.claimIndexJob(0, 100);
    ok(abandoned);
    const reader = new DatabaseSync(path, { readOnly: true });
    try {
      await backup(reader, restoredPath);
    } finally {
      reader.close();
    }
    const gitRoot = join(directory, 'git');
    cpSync(repo.root, gitRoot, { recursive: true });
    const restored = openStore(restoredPath, []);
    try {
      strictEqual(restored.jobState(jobId)?.status, 'running');
      const worker = createIndexWorker({ store: restored, gitRoot, now: () => 101 });
      strictEqual(await worker.runOnce(), true);
      strictEqual(restored.jobState(jobId)?.attempts, 2);
      deepStrictEqual(states(restored), ['indexed']);
      ok(restored.graph.findSnapshot({ repository: 'acme/app', commit: repo.commits[1] }));
      strictEqual(restored.completeJob(abandoned), false);
      strictEqual(store.jobState(jobId)?.status, 'running');
    } finally {
      restored.close();
    }
  } finally {
    store.close();
  }
});

test('reads the worker count setting', () => {
  strictEqual(workerCount(undefined), 2);
  strictEqual(workerCount('3'), 3);
  strictEqual(workerCount('0'), 0);
  strictEqual(workerCount('99'), 8);
  strictEqual(workerCount('many'), 2);
  strictEqual(workerCount('-2'), 2);
});
