import { deepStrictEqual, ok, strictEqual } from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
import { afterEach, beforeEach, test, type TestContext } from 'node:test';
import { createApp } from '../src/server/app.ts';
import type { RateLimitSettings } from '../src/server/http/rate-limit.ts';
import { readProcessDiagnostics } from '../src/server/http/process-diagnostics.ts';
import { createSummaryService } from '../src/server/summary/index.ts';
import { openStore } from '../src/server/store/index.ts';
import { visitorCookieName } from '../src/server/visitors/index.ts';
import { createMergeRepo } from './support/merge-repo.ts';
import { fakeOverview, startFakeSie, type FakeSie } from './support/fake-sie.ts';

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

const alice = 'AAAAAAAAAAAAAAAAAAAAAA';
const url = '/api/repositories/acme/app/merges/7/overview/summary';

function setup(context: TestContext, options: { overviewPerDay?: number; stateLimits?: RateLimitSettings['stateLimits']; secondMerge?: boolean; budget?: { inputTokens: number; outputTokens: number }; withSummaries?: boolean } = {}) {
  const repo = createMergeRepo(
    context,
    { 'src/a.ts': 'export function a() {\n  return 1;\n}\n', 'README.md': '# App\n' },
    { 'src/a.ts': 'export function a() {\n  return 2;\n}\n', 'README.md': '# App\n\nMore.\n' },
  );
  const store = openStore(':memory:', []);
  const budget = options.budget ?? { inputTokens: 100_000, outputTokens: 10_000 };
  const summaries = createSummaryService({ store: store.summaries, usage: store.sieUsage, sie: { baseUrl: sie.url, usage: store.sieUsage }, budget });
  const record = repo.repository(options.secondMerge ? [[7, 0, 1], [8, 0, 1]] : [[7, 0, 1]]);
  const app = createApp({
    gitRoot: repo.root,
    catalog: [record],
    graph: store.graph,
    sieUsage: store.sieUsage,
    sieBudget: budget,
    summaries: options.withSummaries === false ? undefined : summaries,
    limits: { overviewPerDay: options.overviewPerDay, stateLimits: options.stateLimits },
  });
  context.after(async () => {
    await app.close();
    store.close();
  });
  const get = (path = url) => app.inject({ url: path });
  return { app, get, repo, store };
}

test('writes a summary from the merge facts, cites landed files only, and sends the changed lines to the model', async (context) => {
  sie.chatContent = {
    ...fakeOverview(['src/a.ts', 'README.md']),
    facts: [
      { title: 'Return value', line: 'a() now returns 2.', paths: ['src/a.ts'] },
      { title: 'Invented', line: 'Not in this change.', paths: ['src/missing.ts'] },
      { title: 'Docs', line: 'The README grew.', paths: ['README.md'] },
    ],
  };
  const { get } = setup(context);
  const body = (await get()).json();
  strictEqual(body.state, 'ready');
  strictEqual(body.cached, false);
  deepStrictEqual(body.summary.facts.map((fact: { paths: string[] }) => fact.paths), [['src/a.ts'], ['README.md']]);
  const prompt = sie.calls[0].body!.messages[1].content as string;
  ok(prompt.includes('modified src/a.ts'));
  ok(prompt.includes('+  return 2;'));
});

test('a repeat open is a cache hit, and regenerate calls the model again', async (context) => {
  const { get, app } = setup(context);
  await get();
  const again = (await get()).json();
  strictEqual(again.cached, true);
  strictEqual(sie.calls.length, 1);
  const regenerated = (await app.inject({ method: 'POST', url })).json();
  strictEqual(regenerated.state, 'ready');
  strictEqual(sie.calls.length, 2);
});

test('falls back to the computed overview when SIE is down or summaries are off', async (context) => {
  sie.mode = 'down';
  const down = setup(context);
  const body = (await down.get()).json();
  strictEqual(body.state, 'fallback');
  strictEqual(body.reason, 'unavailable');
  const overview = (await down.get('/api/repositories/acme/app/merges/7/overview')).json();
  strictEqual(overview.state, 'available');
  strictEqual((await setup(context, { withSummaries: false }).get()).json().state, 'fallback');
});

test('a visitor reaching the daily cap on generated overviews gets the fallback, not an error', async (context) => {
  const { app } = setup(context, { overviewPerDay: 1 });
  const post = () => app.inject({ method: 'POST', url, headers: { cookie: `${visitorCookieName}=${alice}` } });
  strictEqual((await post()).json().state, 'ready');
  const limited = await post();
  strictEqual(limited.statusCode, 200);
  strictEqual(limited.json().reason, 'visitor-cap');
  strictEqual(sie.calls.length, 1);
});

test('the site-wide token budget stops generation and private diagnostics report what is left', async (context) => {
  const { get, app } = setup(context, { budget: { inputTokens: 1_000, outputTokens: 10_000 } });
  strictEqual((await get()).json().state, 'ready');
  const regenerate = (await app.inject({ method: 'POST', url })).json();
  strictEqual(regenerate.reason, 'daily-budget');
  strictEqual(regenerate.message, 'Daily AI limit reached; showing source evidence');
  const { sie: health } = readProcessDiagnostics(app);
  strictEqual(health.inputTokensToday, 1500);
  strictEqual(health.remaining.inputTokens, 0);
  strictEqual(health.remaining.outputTokens, 9_800);
  strictEqual(health.creditsToday, 0.5);
});

test('an unknown merge is not found', async (context) => {
  const { get } = setup(context);
  strictEqual((await get('/api/repositories/acme/app/merges/99/overview/summary')).statusCode, 404);
});

test('overview admission pressure keeps the computed fallback, suppresses generation, and does not poison the cached result', async (context) => {
  const { app } = setup(context, { overviewPerDay: 2, stateLimits: { keys: 1 } });
  const visit = (method: 'GET' | 'POST', remoteAddress: string) => app.inject({ method, url, remoteAddress });
  strictEqual((await visit('POST', '127.0.0.1')).json().state, 'ready');
  const held = await visit('POST', '127.0.0.2');
  strictEqual(held.statusCode, 200);
  strictEqual(held.json().reason, 'unavailable');
  strictEqual(held.json().message, 'The summary is unavailable; showing the computed overview');
  strictEqual(sie.calls.length, 1);
  const cached = (await visit('GET', '127.0.0.2')).json();
  strictEqual(cached.state, 'ready');
  strictEqual(cached.cached, true);
  strictEqual(sie.calls.length, 1);
  strictEqual((await visit('POST', '127.0.0.1')).json().state, 'ready');
  strictEqual(sie.calls.length, 2);
});

test('shared pressure on a merge view does not hold the next eligible viewer behind a revision-wide failure', async (context) => {
  const { app } = setup(context, { overviewPerDay: 2, stateLimits: { keys: 1 }, secondMerge: true });
  const active = '127.0.0.1';
  const waiting = '127.0.0.2';
  strictEqual((await app.inject({ method: 'POST', url, remoteAddress: active })).json().state, 'ready');
  const view = (remoteAddress: string) => app.inject({ url: '/api/repositories/acme/app/merges/8/view', remoteAddress });
  const denied = (await view(waiting)).json();
  deepStrictEqual(denied.summary, { state: 'fallback', reason: 'unavailable', message: 'The summary is unavailable; showing the computed overview' });
  strictEqual(denied.overview.state, 'available');
  strictEqual(sie.calls.length, 1);
  let next = (await view(active)).json();
  for (let attempt = 0; next.summary.state === 'pending' && attempt < 250; attempt++) {
    await delay(20);
    next = (await view(active)).json();
  }
  strictEqual(next.summary.state, 'ready');
  strictEqual(sie.calls.length, 2);
  strictEqual((await view(waiting)).json().summary.state, 'ready');
  strictEqual(sie.calls.length, 2);
});
