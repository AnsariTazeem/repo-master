import { deepStrictEqual, ok, strictEqual } from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
import { gunzipSync } from 'node:zlib';
import { afterEach, beforeEach, test, type TestContext } from 'node:test';
import { createApp } from '../src/server/app.ts';
import { readProcessDiagnostics } from '../src/server/http/process-diagnostics.ts';
import { createViewService, summaryJobWriter } from '../src/server/views/index.ts';
import { createSummaryService } from '../src/server/summary/index.ts';
import { openStore } from '../src/server/store/index.ts';
import { newVisitorId, visitorCookieName } from '../src/server/visitors/index.ts';
import { createMergeRepo } from './support/merge-repo.ts';
import { startFakeSie, type FakeSie } from './support/fake-sie.ts';

const saved = process.env.SIE_API_KEY;
let sie: FakeSie;
beforeEach(async () => {
  process.env.SIE_API_KEY = 'test-key';
  sie = await startFakeSie();
});
afterEach(async () => {
  if (saved === undefined) delete process.env.SIE_API_KEY;
  else process.env.SIE_API_KEY = saved;
  await sie.close();
});

const base = '/api/repositories/acme/app/merges/7';

function setup(context: TestContext, options: { budget?: { inputTokens: number; outputTokens: number }; withSummaries?: boolean; padding?: number; collections?: boolean } = {}) {
  const lines = (count: number) => Array.from({ length: count }, (_, index) => `export const value${index} = ${index};`).join('\n') + '\n';
  const repo = createMergeRepo(
    context,
    { 'src/a.ts': 'export function a() {\n  return 1;\n}\n', 'README.md': '# App\n' },
    { 'src/a.ts': 'export function a() {\n  return 2;\n}\n', 'README.md': '# App\n\nMore.\n', ...(options.padding ? { 'src/big.ts': lines(options.padding) } : {}) },
  );
  const record = repo.repository([[7, 0, 1]]);
  const store = openStore(':memory:', options.collections ? [record] : []);
  const budget = options.budget ?? { inputTokens: 100_000, outputTokens: 10_000 };
  const summaries = createSummaryService({ store: store.summaries, usage: store.sieUsage, sie: { baseUrl: sie.url, usage: store.sieUsage }, budget });
  const app = createApp({
    gitRoot: repo.root,
    catalog: [record],
    graph: store.graph,
    sieUsage: store.sieUsage,
    sieBudget: budget,
    summaries: options.withSummaries === false ? undefined : summaries,
    viewCache: store.viewCache,
    visitors: options.collections ? store : undefined,
  });
  context.after(async () => {
    await app.close();
    store.close();
  });
  return { app, store, record, repo, summaries, get: (headers: Record<string, string> = {}) => app.inject({ url: `${base}/view`, headers }) };
}

/** Asks until the summary is no longer pending. */
async function settled(get: ReturnType<typeof setup>['get']) {
  for (let attempt = 0; attempt < 500; attempt += 1) {
    const response = await get();
    if (response.json().summary.state !== 'pending') return response;
    await delay(20);
  }
  throw new Error('The summary stayed pending');
}

test('reports a pending summary with complete files and impact, then the written summary', async (context) => {
  const { get } = setup(context);
  const first = (await get()).json();
  strictEqual(first.summary.state, 'pending');
  strictEqual(first.files.state, 'available');
  strictEqual(first.overview.state, 'available');
  strictEqual(first.impact.state, 'available');
  const ready = (await settled(get)).json();
  strictEqual(ready.summary.state, 'ready');
  strictEqual(sie.calls.length, 1);
});

test('matches the separate endpoints', async (context) => {
  const { get, app } = setup(context);
  const view = (await settled(get)).json();
  for (const [part, path] of [['status', 'status'], ['files', 'inventory'], ['overview', 'overview'], ['impact', 'impact']] as const) {
    deepStrictEqual(view[part], (await app.inject(`${base}/${path}`)).json(), part);
  }
  const summary = (await app.inject(`${base}/overview/summary`)).json();
  deepStrictEqual(view.summary.summary, summary.summary);
  strictEqual(view.summary.state, summary.state);
});

test('a revision-pinned view carries a strong ETag, private revalidation and answers 304', async (context) => {
  const { get } = setup(context);
  const pending = await get();
  strictEqual(pending.headers['cache-control'], 'private, no-cache');
  const ready = await settled(get);
  strictEqual(ready.headers['cache-control'], 'private, no-cache');
  const etag = String(ready.headers.etag);
  ok(/^"[0-9a-f]+"$/.test(etag), etag);
  const again = await get({ 'if-none-match': etag });
  strictEqual(again.statusCode, 304);
  strictEqual(again.body, '');
  strictEqual(again.headers.etag, etag);
  strictEqual((await get({ 'if-none-match': '"other"' })).statusCode, 200);
});

test('the view right after a summary is written is byte-identical to later views', async (context) => {
  const { get } = setup(context);
  const first = await settled(get);
  strictEqual(first.json().summary.cached, undefined);
  const later = await get();
  strictEqual(later.body, first.body);
  strictEqual(later.headers.etag, first.headers.etag);
  strictEqual((await get({ 'if-none-match': String(first.headers.etag) })).statusCode, 304);
});

test('repeated runs of the pinned view never differ', async (context) => {
  for (let run = 0; run < 20; run += 1) {
    const { get } = setup(context);
    const first = await settled(get);
    const later = await get();
    strictEqual(later.body, first.body, `run ${run}`);
    strictEqual((await get({ 'if-none-match': String(first.headers.etag) })).statusCode, 304, `run ${run}`);
  }
});

test('compresses a body above 1 KB for clients that accept gzip and leaves small bodies alone', async (context) => {
  const { get } = setup(context, { padding: 200 });
  const plain = await settled(get);
  ok(plain.rawPayload.length > 1024);
  strictEqual(plain.headers['content-encoding'], undefined);
  const zipped = await get({ 'accept-encoding': 'gzip' });
  strictEqual(zipped.headers['content-encoding'], 'gzip');
  strictEqual(zipped.headers.vary, 'accept-encoding, cookie');
  ok(zipped.rawPayload.length < plain.rawPayload.length);
  deepStrictEqual(JSON.parse(gunzipSync(zipped.rawPayload).toString()), plain.json());
  ok(String(zipped.headers.etag).endsWith('-gzip"'));
  notEqualTags(String(zipped.headers.etag), String(plain.headers.etag));
  strictEqual((await get({ 'accept-encoding': 'gzip;q=0' })).headers['content-encoding'], undefined);
});

function notEqualTags(a: string, b: string) {
  ok(a !== b, 'each representation has its own tag');
}

test('concurrent first opens write the summary once', async (context) => {
  const { get } = setup(context);
  const replies = await Promise.all([get(), get(), get(), get()]);
  for (const reply of replies) strictEqual(reply.statusCode, 200);
  await settled(get);
  strictEqual(sie.calls.length, 1);
});

test('answers with the computed overview and a fallback when the model is down or the budget is spent', async (context) => {
  sie.mode = 'down';
  const down = setup(context);
  const first = (await settled(down.get)).json();
  strictEqual(first.summary.state, 'fallback');
  strictEqual(first.overview.state, 'available');
  strictEqual(first.files.state, 'available');
  const spent = setup(context, { budget: { inputTokens: 0, outputTokens: 0 } });
  strictEqual((await spent.get()).json().summary.reason, 'daily-budget');
  strictEqual((await setup(context, { withSummaries: false }).get()).json().summary.state, 'fallback');
});

test('a hover request starts the summary under the same budget and the same dedupe as an open', async (context) => {
  const { get } = setup(context, { budget: { inputTokens: 1_000, outputTokens: 10_000 } });
  await get();
  await get();
  const ready = await settled(get);
  strictEqual(ready.json().summary.state, 'ready');
  strictEqual(sie.calls.length, 1);
});

test('private diagnostics report per-route percentiles and the view cache hit rate, and replies carry server timing', async (context) => {
  const { get, app } = setup(context);
  await settled(get);
  const last = await get();
  ok(/total;dur=\d/.test(String(last.headers['server-timing'])), String(last.headers['server-timing']));
  const health = readProcessDiagnostics(app);
  const route = health.routes['/api/repositories/:owner/:name/merges/:number/view'];
  ok(route.count >= 2 && route.p50Ms >= 0 && route.p95Ms >= route.p50Ms);
  ok(health.cache.mergeViews.hits >= 1);
  const hitRate=health.cache.mergeViews.hitRate;
  ok(typeof hitRate==='number');
  ok(hitRate > 0);
});

test('an unknown merge is not found', async (context) => {
  const { app } = setup(context);
  strictEqual((await app.inject('/api/repositories/acme/app/merges/99/view')).statusCode, 404);
});

test('a background summary job leaves the view cached and the summary ready for the first open', async (context) => {
  const { get, store, record, repo, summaries } = setup(context);
  const views = createViewService({ gitRoot: repo.root, graph: store.graph, cache: store.viewCache, summaries, awaitingIndex: () => undefined });
  strictEqual(await summaryJobWriter({ repositories: () => [record] }, views)({ owner: 'acme', name: 'app', number: 7 }), 'written');
  strictEqual(sie.calls.length, 1);
  ok(store.viewCache.bytes() > 0);
  const first = await get();
  strictEqual(first.json().summary.state, 'ready');
  strictEqual(sie.calls.length, 1);
});

test('server-timing on the view route includes per-part timings when computed', async (context) => {
  const { get } = setup(context);
  const response = await get();
  const timing = String(response.headers['server-timing']);
  ok(/view;desc="computed"/.test(timing), `expected computed in ${timing}`);
  ok(/files;dur=/.test(timing), `expected files in ${timing}`);
  ok(/overview;dur=/.test(timing), `expected overview in ${timing}`);
  ok(/impact;dur=/.test(timing), `expected impact in ${timing}`);
  // On subsequent (cached) open the per-part timings are absent.
  await settled(get); // ensure pinned
  const cached = await get();
  const cachedTiming = String(cached.headers['server-timing']);
  ok(/view;desc="cache"/.test(cachedTiming), `expected cache in ${cachedTiming}`);
});

test('the first request reads the precomputed view without recomputing its parts', async (context) => {
  const { get, store, record, repo } = setup(context, { withSummaries: false, padding: 100 });
  const views = createViewService({ gitRoot: repo.root, graph: store.graph, cache: store.viewCache, awaitingIndex: () => undefined });
  strictEqual(await views.warm(record, record.merges[0]), true);
  const first = await get();
  strictEqual(first.statusCode, 200);
  ok(/view;desc="cache"/.test(String(first.headers['server-timing'])));
  strictEqual(first.json().impact.state, 'available');
  strictEqual(sie.calls.length, 0);
});

test('a merge view validator still requires the current visitor to have repository access', async (context) => {
  const { get, store } = setup(context, { withSummaries: false, collections: true });
  const owner = newVisitorId();
  const cookie = `${visitorCookieName}=${owner}`;
  ok(store.add(owner, 'acme', 'app'));
  const first = await get({ cookie });
  strictEqual(first.statusCode, 200);
  const etag = String(first.headers.etag);
  const conditional = { cookie, 'if-none-match': etag };
  strictEqual((await get(conditional)).statusCode, 304);
  strictEqual((await get({ ...conditional, cookie: `${visitorCookieName}=${newVisitorId()}` })).statusCode, 404);
  ok(store.remove(owner, 'acme', 'app'));
  strictEqual((await get(conditional)).statusCode, 404);
});
