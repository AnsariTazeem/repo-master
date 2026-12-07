import { deepStrictEqual, ok, strictEqual } from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { createApp } from '../src/server/app.ts';
import { createIndexWorker } from '../src/server/merges/index-worker.ts';
import { openStore } from '../src/server/store/store.ts';
import { createMergeRepo } from './support/merge-repo.ts';

const util = 'export function helper() {\n  return 1;\n}\n';
const user = "import { helper } from './util';\nexport function card() {\n  return helper();\n}\n";
const base = '/api/repositories/acme/app/merges/7';

function setup(context: TestContext, backgroundIndexing = true) {
  const repo = createMergeRepo(context, { 'util.ts': util, 'card.ts': user }, { 'util.ts': util.replace('return 1;', 'return 2;') });
  const store = openStore(':memory:', [repo.repository([[7, 0, 1]])]);
  const app = createApp({ store, gitRoot: repo.root, graph: store.graph, backgroundIndexing });
  context.after(async () => {
    await app.close();
    store.close();
  });
  const { repositoryId } = store.enqueueImport({ owner: 'acme', name: 'app', defaultBranch: 'main' }, 0);
  const get = async (path: string) => (await app.inject(`${base}${path}`)).json();
  return { store, app, repositoryId, get, root: repo.root };
}

test('reports each stage of a merge in the status route and the merges list', async (context) => {
  const { store, app, repositoryId, get } = setup(context);
  deepStrictEqual(await get('/status'), { repository: 'acme/app', merge: 7, status: 'inventory-ready' });

  store.enqueueIndex(repositoryId, 7, 0);
  deepStrictEqual(await get('/status'), { repository: 'acme/app', merge: 7, status: 'inventory-ready' });
  const job = store.claimIndexJob(0, 1000)!;
  store.setIndexProgress(job, 2, 4);
  deepStrictEqual(await get('/status'), { repository: 'acme/app', merge: 7, status: 'indexing', progress: { done: 2, total: 4 } });
  const listed = (await app.inject('/api/repositories/acme/app/merges')).json();
  deepStrictEqual(listed.merges[0].index, { status: 'indexing', progress: { done: 2, total: 4 } });

  store.failJob(job, 'The merge could not be indexed from the local Git data.');
  deepStrictEqual(await get('/status'), {
    repository: 'acme/app',
    merge: 7,
    status: 'failed',
    reason: 'The merge could not be indexed from the local Git data.',
  });
  strictEqual((await app.inject('/api/repositories/acme/app/merges/99/status')).statusCode, 404);
});

test('impact answers indexing while the job runs and the report after it finishes', async (context) => {
  const { store, repositoryId, get, root } = setup(context);
  store.enqueueIndex(repositoryId, 7, 0);

  const waiting = await get('/impact');
  strictEqual(waiting.state, 'indexing');
  strictEqual(waiting.status, 'inventory-ready');
  strictEqual(waiting.merge, 7);

  const job = store.claimIndexJob(0, 100_000)!;
  store.setIndexProgress(job, 1, 4);
  deepStrictEqual((await get('/impact')).progress, { done: 1, total: 4 });
  strictEqual((await get('/overview')).state, 'indexing');

  const answer = await get('/impact');
  strictEqual(answer.status, 'indexing');
  store.retryJob(job, 'again', 0);
  await createIndexWorker({ store, gitRoot: root }).drain();

  const report = await get('/impact');
  strictEqual(report.state, 'available');
  ok(report.findings.some((finding: { changed: { id: string } }) => finding.changed.id === 'symbol:util.ts#helper'));
  strictEqual((await get('/overview')).state, 'available');
  strictEqual((await get('/status')).status, 'indexed');
});

test('chat answers indexing instead of waiting for the index', async (context) => {
  const { store, app, repositoryId, get, root } = setup(context);
  store.enqueueIndex(repositoryId, 7, 0);
  const ask = () => app.inject({ method: 'POST', url: '/api/chat', payload: { repository: 'acme/app', merge: 7, question: 'What calls helper?' } });
  const waiting = (await ask()).json();
  strictEqual(waiting.state, 'indexing');
  strictEqual(waiting.id, undefined);

  await createIndexWorker({ store, gitRoot: root }).drain();
  const answered = (await ask()).json();
  strictEqual(answered.state, undefined);
  ok(answered.id);
  strictEqual((await get('/status')).status, 'indexed');
});

test('a failed index is reported as unavailable with its reason', async (context) => {
  const { store, repositoryId, get } = setup(context);
  store.enqueueIndex(repositoryId, 7, 0, 1);
  store.failJob(store.claimIndexJob(0, 1000)!, 'Indexing took longer than the time allowed.');
  const impact = await get('/impact');
  strictEqual(impact.state, 'unavailable');
  strictEqual(impact.reason, 'Indexing took longer than the time allowed.');
});

test('without background indexing a request indexes the merge itself', async (context) => {
  const { store, repositoryId, get } = setup(context, false);
  store.enqueueIndex(repositoryId, 7, 0);
  strictEqual((await get('/impact')).state, 'available');
});
