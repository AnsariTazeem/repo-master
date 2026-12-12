import { deepStrictEqual, ok, strictEqual } from 'node:assert/strict';
import { afterEach, beforeEach, test, type TestContext } from 'node:test';
import { createApp } from '../src/server/app.ts';
import { createSemanticService, dailyEmbedBudget } from '../src/server/embeddings/index.ts';
import { createEmbedWorker } from '../src/server/jobs/embed-worker.ts';
import { createIndexWorker } from '../src/server/jobs/index-worker.ts';
import { openStore, type Store } from '../src/server/store/store.ts';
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

const dailyTokens = 50_000;

function setup(context: TestContext, tokens = dailyTokens) {
  const repo = createMergeRepo(context, { 'util.ts': util }, { 'util.ts': util.replace('return 1;', 'return 2;') });
  const store = openStore(':memory:', [repo.repository([[7, 0, 1]])]);
  context.after(() => store.close());
  const { repositoryId } = store.enqueueImport({ owner: 'acme', name: 'app', defaultBranch: 'main' }, 0);
  store.enqueueIndex(repositoryId, 7, 0);
  const semantic = createSemanticService({
    embeddings: store.embeddings,
    graph: store.graph,
    settings: { model: 'BAAI/bge-m3', batchSize: 8, baseUrl: sie.url, sleep: async () => {}, budget: dailyEmbedBudget(store, tokens) },
    chunkCap: 100,
  });
  const lines: Array<Record<string, unknown>> = [];
  const embedWorker = createEmbedWorker({ store, gitRoot: repo.root, embed: semantic.embed, dailyTokens: tokens, log: (line) => lines.push(line) });
  const indexWorker = createIndexWorker({ store, gitRoot: repo.root, log: () => {} });
  return { repo, store, semantic, embedWorker, indexWorker, lines, repositoryId };
}
const progressOf = (store: Store, repo: { commits: string[] }) => store.embeddings.progress('acme/app', repo.commits[1], 'BAAI/bge-m3');

test('indexing a merge never embeds it', async (context) => {
  const { repo, store, indexWorker } = setup(context);
  await indexWorker.drain();
  strictEqual(progressOf(store, repo), undefined);
  strictEqual(sie.calls.length, 0);
});

test('a repository nobody has asked about is never embedded', async (context) => {
  const { repo, store, indexWorker, embedWorker } = setup(context);
  await indexWorker.drain();
  strictEqual(await embedWorker.runOnce(), false);
  strictEqual(progressOf(store, repo), undefined);
  strictEqual(sie.calls.length, 0);
});

test('embeds the landed revision after a visitor asks about the repository and shows progress in the status', async (context) => {
  const { repo, store, semantic, indexWorker, embedWorker, lines } = setup(context);
  await indexWorker.drain();
  strictEqual(store.requestEmbedding('acme', 'app', Date.now()), 1);
  strictEqual(await embedWorker.runOnce(), true);
  deepStrictEqual(progressOf(store, repo), { status: 'done', done: 1, total: 1 });
  strictEqual(store.embeddings.progress('acme/app', repo.commits[0], 'BAAI/bge-m3'), undefined);
  ok(store.embedTokensToday() > 0);

  const summaries = lines.filter((line) => line.event === 'embed-job');
  strictEqual(summaries.length, 1);
  deepStrictEqual({ status: summaries[0].status, chunks: summaries[0].chunks, calls: summaries[0].calls, credits: summaries[0].credits }, { status: 'done', chunks: 1, calls: 1, credits: 0.5 });

  const app = createApp({ store, graph: store.graph, gitRoot: repo.root, semantic: semantic.search });
  context.after(() => void app.close());
  const status = (await app.inject('/api/repositories/acme/app/merges/7/status')).json();
  strictEqual(status.status, 'indexed');
  deepStrictEqual(status.embedding, { status: 'done', done: 1, total: 1 });
});

test('with an index job and an embedding job both due, the index job runs first', async (context) => {
  const { repo, store, indexWorker, embedWorker, repositoryId } = setup(context);
  await indexWorker.drain();
  store.requestEmbedding('acme', 'app', Date.now());
  store.saveMerge(repositoryId, { number: 8, url: 'https://github.com/acme/app/pull/8', before: repo.commits[0], landed: repo.commits[1] });
  store.enqueueIndex(repositoryId, 8, Date.now() - 1);
  strictEqual(await embedWorker.runOnce(), false);
  strictEqual(sie.calls.length, 0);
  await indexWorker.drain();
  strictEqual(await embedWorker.runOnce(), true);
  ok(sie.calls.length > 0);
});

test('a merge stays indexed when SIE is down and embedding is retried later', async (context) => {
  const { repo, store, semantic, indexWorker, embedWorker } = setup(context);
  sie.mode = 'down';
  await indexWorker.drain();
  store.requestEmbedding('acme', 'app', Date.now());
  await embedWorker.runOnce();
  strictEqual(progressOf(store, repo)?.status, 'unavailable');
  const app = createApp({ store, graph: store.graph, gitRoot: repo.root, semantic: semantic.search });
  context.after(() => void app.close());
  strictEqual((await app.inject('/api/repositories/acme/app/merges/7/status')).json().status, 'indexed');
});

test('a failing embedder never fails the indexing job', async (context) => {
  const { repo, store, indexWorker } = setup(context);
  await indexWorker.drain();
  const failing = createEmbedWorker({
    store,
    gitRoot: repo.root,
    dailyTokens,
    log: () => {},
    embed: () => {
      throw new Error('boom');
    },
  });
  store.requestEmbedding('acme', 'app', Date.now());
  await failing.runOnce();
  const app = createApp({ store, graph: store.graph, gitRoot: repo.root });
  context.after(() => void app.close());
  strictEqual((await app.inject('/api/repositories/acme/app/merges/7/status')).json().status, 'indexed');
});

test('embedding stops at the daily token budget and resumes on the next UTC day', async (context) => {
  const { repo, store, indexWorker, embedWorker } = setup(context, 10);
  await indexWorker.drain();
  store.requestEmbedding('acme', 'app', Date.now());
  const began = Date.now();
  store.addEmbedTokens(10, began);
  strictEqual(await embedWorker.runOnce(), false);
  strictEqual(sie.calls.length, 0);
  strictEqual(progressOf(store, repo), undefined);
  // The next UTC day starts with an empty count.
  strictEqual(store.embedTokensToday(began + 24 * 60 * 60 * 1000), 0);
});

test('a batch that would pass the daily budget is not sent, and search falls back to keywords', async (context) => {
  const { repo, store, semantic, indexWorker, embedWorker, lines } = setup(context, 5);
  await indexWorker.drain();
  store.requestEmbedding('acme', 'app', Date.now());
  strictEqual(await embedWorker.runOnce(), true);
  strictEqual(sie.calls.length, 0);
  strictEqual(store.embedTokensToday(), 0);
  strictEqual(lines.at(-1)?.status, 'retry');
  const outcome = await semantic.search.search({ repository: 'acme/app', commits: [repo.commits[1]], question: 'helper' });
  strictEqual(outcome.status, 'unavailable');
});
