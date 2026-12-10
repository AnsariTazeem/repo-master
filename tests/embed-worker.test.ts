import { deepStrictEqual, strictEqual } from 'node:assert/strict';
import { afterEach, beforeEach, test, type TestContext } from 'node:test';
import { createApp } from '../src/server/app.ts';
import { createSemanticService } from '../src/server/embeddings/index.ts';
import { createIndexWorker } from '../src/server/jobs/index-worker.ts';
import { openStore } from '../src/server/store/store.ts';
import { startFakeSie, type FakeSie } from './support/fake-sie.ts';
import { createMergeRepo } from './support/merge-repo.ts';

let sie: FakeSie;
const saved = process.env.SIE_API_KEY;
beforeEach(async () => {
  process.env.SIE_API_KEY = 'test-key';
  sie = await startFakeSie();
});
afterEach(async () => {
  if (saved === undefined) delete process.env.SIE_API_KEY;
  else process.env.SIE_API_KEY = saved;
  await sie.close();
});

const util = 'export function helper() {\n  return 1;\n}\n';

function setup(context: TestContext) {
  const repo = createMergeRepo(context, { 'util.ts': util }, { 'util.ts': util.replace('return 1;', 'return 2;') });
  const store = openStore(':memory:', [repo.repository([[7, 0, 1]])]);
  context.after(() => store.close());
  store.enqueueImport({ owner: 'acme', name: 'app', defaultBranch: 'main' }, 0);
  store.enqueueIndex(1, 7, 0);
  const semantic = createSemanticService({
    embeddings: store.embeddings,
    graph: store.graph,
    settings: { model: 'BAAI/bge-m3', batchSize: 8, baseUrl: sie.url, sleep: async () => {} },
    chunkCap: 100,
  });
  return { repo, store, semantic };
}

test('embeds the landed revision after the merge is indexed and shows progress in the status', async (context) => {
  const { repo, store, semantic } = setup(context);
  const worker = createIndexWorker({ store, gitRoot: repo.root, embed: semantic.embed });
  await worker.drain();
  const landed = repo.commits[1];
  deepStrictEqual(store.embeddings.progress('acme/app', landed, 'BAAI/bge-m3'), { status: 'done', done: 1, total: 1 });
  strictEqual(store.embeddings.progress('acme/app', repo.commits[0], 'BAAI/bge-m3'), undefined);

  const app = createApp({ store, graph: store.graph, gitRoot: repo.root, semantic: semantic.search });
  context.after(() => void app.close());
  const status = (await app.inject('/api/repositories/acme/app/merges/7/status')).json();
  strictEqual(status.status, 'indexed');
  deepStrictEqual(status.embedding, { status: 'done', done: 1, total: 1 });
});

test('a merge stays indexed when SIE is down and embedding is reported unavailable', async (context) => {
  const { repo, store, semantic } = setup(context);
  sie.mode = 'down';
  const worker = createIndexWorker({ store, gitRoot: repo.root, embed: semantic.embed });
  await worker.drain();
  strictEqual(store.embeddings.progress('acme/app', repo.commits[1], 'BAAI/bge-m3')?.status, 'unavailable');
  const app = createApp({ store, graph: store.graph, gitRoot: repo.root, semantic: semantic.search });
  context.after(() => void app.close());
  strictEqual((await app.inject('/api/repositories/acme/app/merges/7/status')).json().status, 'indexed');
});

test('a failing embedder never fails the indexing job', async (context) => {
  const { repo, store } = setup(context);
  const worker = createIndexWorker({
    store,
    gitRoot: repo.root,
    embed: () => {
      throw new Error('boom');
    },
  });
  await worker.drain();
  const app = createApp({ store, graph: store.graph, gitRoot: repo.root });
  context.after(() => void app.close());
  strictEqual((await app.inject('/api/repositories/acme/app/merges/7/status')).json().status, 'indexed');
});
