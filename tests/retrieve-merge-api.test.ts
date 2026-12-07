import { deepStrictEqual, ok, strictEqual } from 'node:assert/strict';
import { afterEach, beforeEach, test, type TestContext } from 'node:test';
import { createApp } from '../src/server/app.ts';
import type { RetrievalResult } from '../src/server/retrieval/retrieve.ts';
import { openStore } from '../src/server/store/store.ts';
import { createMergeRepo } from './support/merge-repo.ts';

const util = 'export function helper() {\n  return 1;\n}\n';
const first = {
  'lib/util.ts': util,
  'ui/Card.tsx': "import { helper } from '../lib/util';\nexport function Card() {\n  return helper();\n}\n",
  'lib/util.test.ts': "import { helper } from './util';\nexport function checkHelper() {\n  return helper() === 1;\n}\n",
};
const second = { ...first, 'lib/util.ts': util.replace('return 1;', 'return 11; // retries exhausted') };
const third = { ...second, 'ui/Card.tsx': first['ui/Card.tsx'].replace('helper()', 'helper() + 1') };

function setup(context: TestContext) {
  const repo = createMergeRepo(context, first, second, third);
  const store = openStore(':memory:', []);
  const catalog = [repo.repository([[7, 0, 1], [8, 1, 2]])];
  const app = createApp({ gitRoot: repo.root, catalog, graph: store.graph });
  context.after(async () => {
    await app.close();
    store.close();
  });
  const retrieve = async (payload: unknown) => app.inject({ method: 'POST', url: '/api/retrieve', payload: payload as object });
  return { repo, retrieve };
}

test('returns ranked evidence with provenance, scores, the ranker and coverage notes', async (context) => {
  const { repo, retrieve } = setup(context);
  const response = await retrieve({ repository: 'acme/app', merge: 7, question: 'Where does helper return a value?', limit: 5 });
  strictEqual(response.statusCode, 200);
  const result = response.json() as Extract<RetrievalResult, { state: 'available' }>;
  strictEqual(result.state, 'available');
  strictEqual(result.baseline, 'exact+bm25+graph');
  deepStrictEqual(result.ranker, { requested: 'auto', used: 'baseline', status: 'ok' });
  ok(result.evidence.length > 0 && result.evidence.length <= 5);
  result.evidence.forEach((entry, index) => {
    strictEqual(entry.rank, index + 1);
    strictEqual(entry.repository, 'acme/app');
    ok(entry.commit === repo.commits[0] || entry.commit === repo.commits[1]);
    ok(entry.startLine >= 1 && entry.endLine >= entry.startLine && entry.path && entry.text);
    ok(typeof entry.score === 'number');
  });
  ok(result.evidence.some((entry) => entry.path === 'lib/util.ts' && entry.text.includes('retries exhausted')));
  ok(Array.isArray(result.coverage.notes));
  deepStrictEqual(result.coverage.merges, [7]);
});

test('is deterministic and keeps each merge to its own revisions', async (context) => {
  const { repo, retrieve } = setup(context);
  const ask = async (merge?: number) =>
    (await retrieve({ repository: 'acme/app', ...(merge ? { merge } : {}), question: 'helper Card', limit: 50 })).json() as Extract<RetrievalResult, { state: 'available' }>;

  deepStrictEqual(await ask(7), await ask(7));
  const seven = await ask(7);
  ok(seven.evidence.every((entry) => entry.merge === 7 && [repo.commits[0], repo.commits[1]].includes(entry.commit)));
  const eight = await ask(8);
  ok(eight.evidence.length > 0 && eight.evidence.every((entry) => entry.merge === 8 && [repo.commits[1], repo.commits[2]].includes(entry.commit)));

  const all = await ask();
  deepStrictEqual(all.coverage.merges, [7, 8]);
  strictEqual(new Set(all.evidence.map((entry) => entry.id)).size, all.evidence.length);
  ok(all.evidence.some((entry) => entry.merge === 7) && all.evidence.some((entry) => entry.merge === 8));
});

test('rejects malformed requests and unknown targets', async (context) => {
  const { retrieve } = setup(context);
  const status = async (payload: unknown) => (await retrieve(payload)).statusCode;
  strictEqual(await status({ question: 'x' }), 400);
  strictEqual(await status({ repository: 'acme', question: 'x' }), 400);
  strictEqual(await status({ repository: 'acme/app', question: '  ' }), 400);
  strictEqual(await status({ repository: 'acme/app', question: 'x', limit: 0 }), 400);
  strictEqual(await status({ repository: 'acme/app', question: 'x', limit: 51 }), 400);
  strictEqual(await status({ repository: 'acme/app', question: 'x', merge: '7' }), 400);
  strictEqual(await status({ repository: 'acme/nope', question: 'x' }), 404);
  strictEqual(await status({ repository: 'acme/app', question: 'x', merge: 99 }), 404);
});

test('reports unavailable when no local Git data exists', async (context) => {
  const store = openStore(':memory:', []);
  const app = createApp({ gitRoot: '/nonexistent', graph: store.graph, catalog: [{ owner: 'acme', name: 'app', defaultBranch: 'main', merges: [{ number: 1, url: 'u', before: 'a'.repeat(40), landed: 'b'.repeat(40) }] }] });
  context.after(async () => {
    await app.close();
    store.close();
  });
  const result = (await app.inject({ method: 'POST', url: '/api/retrieve', payload: { repository: 'acme/app', question: 'helper' } })).json() as RetrievalResult;
  strictEqual(result.state, 'unavailable');
});

test('gives the same excerpt a different ID in each merge that includes it', async (context) => {
  const repo = createMergeRepo(context, first, second);
  const store = openStore(':memory:', []);
  const app = createApp({ gitRoot: repo.root, catalog: [repo.repository([[7, 0, 1], [8, 0, 1]])], graph: store.graph });
  context.after(async () => {
    await app.close();
    store.close();
  });
  const response = await app.inject({ method: 'POST', url: '/api/retrieve', payload: { repository: 'acme/app', question: 'helper return', limit: 50 } });
  const result = response.json() as Extract<RetrievalResult, { state: 'available' }>;
  const keys = result.evidence.map((entry) => `${entry.commit}:${entry.path}:${entry.startLine}:${entry.endLine}`);
  ok(new Set(keys).size < keys.length, 'the shared revision appears in both merges');
  strictEqual(new Set(result.evidence.map((entry) => entry.id)).size, result.evidence.length);
});

const secret = 'test-secret-value';
type Available = Extract<RetrievalResult, { state: 'available' }>;
const savedKey = process.env.SIE_API_KEY;
beforeEach(() => delete process.env.SIE_API_KEY);
afterEach(() => {
  if (savedKey === undefined) delete process.env.SIE_API_KEY;
  else process.env.SIE_API_KEY = savedKey;
});

function setupWithReranker(context: TestContext, fetchScores: (items: string[]) => Response | Promise<Response>) {
  const repo = createMergeRepo(context, first, second, third);
  const store = openStore(':memory:', []);
  const calls: string[] = [];
  const app = createApp({
    gitRoot: repo.root,
    catalog: [repo.repository([[7, 0, 1]])],
    graph: store.graph,
    rerank: {
      maxRetries: 0,
      fetch: async (url, init) => {
        calls.push(String(url));
        const { items } = JSON.parse(String((init as RequestInit).body)) as { items: Array<{ id: string }> };
        return fetchScores(items.map((item) => item.id));
      },
    },
  });
  context.after(async () => {
    await app.close();
    store.close();
  });
  const ask = async (payload: object) =>
    app.inject({ method: 'POST', url: '/api/retrieve', payload: { repository: 'acme/app', merge: 7, question: 'Where does helper return a value?', ...payload } });
  return { ask, calls };
}

test('ranker=sie orders the baseline candidates with the score route and reports it', async (context) => {
  process.env.SIE_API_KEY = secret;
  let favorite = '';
  const favor = (ids: string[]) =>
    new Response(JSON.stringify({ scores: ids.map((item_id, index) => ({ item_id, score: item_id === favorite ? 100 : -index })) }));
  const { ask, calls } = setupWithReranker(context, favor);
  const baseline = (await ask({ ranker: 'baseline' })).json() as Available;
  favorite = baseline.evidence.at(-1)!.id;
  const response = await ask({ ranker: 'sie' });
  const result = response.json() as Available;
  strictEqual(calls.length, 1);
  ok(calls[0].includes('/v1/score/'));
  strictEqual(result.ranker.requested, 'sie');
  strictEqual(result.ranker.used, 'sie');
  strictEqual(result.ranker.status, 'ok');
  strictEqual(result.ranker.model, 'Qwen/Qwen3-Reranker-0.6B');
  ok(typeof result.ranker.latencyMs === 'number');
  strictEqual(result.baseline, 'exact+bm25+graph');
  ok(baseline.evidence.length > 1);
  strictEqual(result.evidence[0].id, favorite);
  deepStrictEqual(result.evidence.map((entry) => entry.id).sort(), baseline.evidence.map((entry) => entry.id).sort());
  result.evidence.forEach((entry, index) => strictEqual(entry.rank, index + 1));
  ok(!response.body.includes(secret));
});

test('ranker=auto uses the reranker only when a key is present', async (context) => {
  const { ask, calls } = setupWithReranker(context, (ids) => new Response(JSON.stringify({ scores: ids.map((item_id, index) => ({ item_id, score: 10 - index })) })));
  const without = (await ask({ ranker: 'auto' })).json() as Available;
  deepStrictEqual([without.ranker.requested, without.ranker.used, without.ranker.status], ['auto', 'baseline', 'ok']);
  strictEqual(calls.length, 0);
  process.env.SIE_API_KEY = secret;
  const withKey = (await ask({})).json() as Available;
  deepStrictEqual([withKey.ranker.requested, withKey.ranker.used], ['auto', 'sie']);
  strictEqual(calls.length, 1);
  strictEqual((await ask({ ranker: 'baseline' })).statusCode, 200);
  strictEqual(calls.length, 1);
});

test('a reranker failure returns the baseline order with the reason and no key', async (context) => {
  process.env.SIE_API_KEY = secret;
  const { ask } = setupWithReranker(context, () => new Response('nope', { status: 500 }));
  const baseline = (await ask({ ranker: 'baseline' })).json() as Available;
  const response = await ask({ ranker: 'sie' });
  const result = response.json() as Available;
  deepStrictEqual([result.ranker.requested, result.ranker.used, result.ranker.status], ['sie', 'baseline', 'unavailable']);
  ok(result.ranker.reason?.includes('500'));
  deepStrictEqual(result.evidence.map((entry) => entry.id), baseline.evidence.map((entry) => entry.id));
  ok(!response.body.includes(secret));
});

test('rejects an unknown ranker', async (context) => {
  const { ask } = setupWithReranker(context, () => new Response('{}'));
  strictEqual((await ask({ ranker: 'other' })).statusCode, 400);
});
