import { deepStrictEqual, ok, strictEqual } from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { createApp } from '../src/server/app.ts';
import { readProcessDiagnostics } from '../src/server/http/process-diagnostics.ts';
import { createQueueHooks } from '../src/server/jobs/queue-hooks.ts';
import { openStore } from '../src/server/store/store.ts';
import { createMergeRepo } from './support/merge-repo.ts';

const util = 'export function helper() {\n  return 1;\n}\n';

function setup(context: TestContext, dailyEmbedTokens = 200_000) {
  const repo = createMergeRepo(context, { 'util.ts': util }, { 'util.ts': util.replace('return 1;', 'return 2;') });
  const store = openStore(':memory:', [repo.repository([[7, 0, 1], [8, 0, 1]])]);
  context.after(() => store.close());
  const { repositoryId } = store.enqueueImport({ owner: 'acme', name: 'app', defaultBranch: 'main' }, 0);
  store.enqueueIndex(repositoryId, 7, 0);
  store.enqueueIndex(repositoryId, 8, 0);
  const queue = createQueueHooks({ store, dailyEmbedTokens });
  const app = createApp({ store, graph: store.graph, gitRoot: repo.root, backgroundIndexing: true, queue });
  context.after(() => void app.close());
  return { app, store };
}

test('reports queue length, running count, oldest waiting age and the day\'s embedding tokens in private diagnostics', async (context) => {
  const { app, store } = setup(context, 1000);
  store.addEmbedTokens(40);
  store.claimIndexJob(Date.now(), 60_000);
  const health = readProcessDiagnostics(app);
  strictEqual(health.status, 'ok');
  strictEqual(health.index?.queued, 1);
  strictEqual(health.index?.running, 1);
  ok(health.index && health.index.oldestWaitSeconds >= 0);
  deepStrictEqual(health.embed, { queued: 0, running: 0, oldestWaitSeconds: 0 });
  deepStrictEqual(health.embeddingTokens, { today: 40, dailyLimit: 1000 });
});

test('opening a merge moves its index job to the front of the queue', async (context) => {
  const { app, store } = setup(context);
  strictEqual((await app.inject('/api/repositories/acme/app/merges/8/status')).statusCode, 200);
  strictEqual(store.claimIndexJob(Date.now(), 60_000)?.number, 8);
});

test('asking about a merge moves its index job forward and allows embedding the repository', async (context) => {
  const { app, store } = setup(context);
  strictEqual(store.queueCounts(Date.now()).embed.queued, 0);
  await app.inject({ method: 'POST', url: '/api/chat', payload: { repository: 'acme/app', merge: 8, question: 'What does helper return?' } });
  strictEqual(store.queueCounts(Date.now()).embed.queued, 2);
  strictEqual(store.claimIndexJob(Date.now(), 60_000)?.number, 8);
});

test('browsing without asking leaves embedding unqueued', async (context) => {
  const { app, store } = setup(context);
  await app.inject('/api/repositories');
  await app.inject('/api/repositories/acme/app/merges/7/status');
  strictEqual(store.queueCounts(Date.now()).embed.queued, 0);
});
