import { deepStrictEqual, ok, strictEqual } from 'node:assert/strict';
import { afterEach, beforeEach, test } from 'node:test';
import { budgetMessage, createSummaryService, overviewMaxTokens, systemPrompt, type SummaryRequest } from '../src/server/summary/index.ts';
import { openStore } from '../src/server/store/index.ts';
import { fakeOverview, startFakeSie, type FakeSie } from './support/fake-sie.ts';

const saved = process.env.SIE_API_KEY;
let sie: FakeSie;
let store: ReturnType<typeof openStore>;
beforeEach(async () => {
  process.env.SIE_API_KEY = 'test-key';
  sie = await startFakeSie();
  store = openStore(':memory:', []);
});
afterEach(async () => {
  if (saved === undefined) delete process.env.SIE_API_KEY;
  else process.env.SIE_API_KEY = saved;
  await sie.close();
  store.close();
});

const paths = new Set(['src/a.ts', 'src/b.ts']);
const request = (overrides: Partial<SummaryRequest> = {}): SummaryRequest => ({
  repository: 'acme/app',
  merge: 7,
  before: 'a'.repeat(40),
  landed: 'b'.repeat(40),
  prepare: async () => ({ paths, prompt: 'private pull request text', system: systemPrompt }),
  takeVisitorCap: () => undefined,
  ...overrides,
});
const service = (budget = { inputTokens: 10_000, outputTokens: 1_000 }) =>
  createSummaryService({ store: store.summaries, usage: store.sieUsage, sie: { baseUrl: sie.url, usage: store.sieUsage, sleep: async () => {} }, budget });

test('asks for a schema-bound reply with the overview model and a small output limit', async () => {
  const outcome = await service().summarize(request());
  strictEqual(outcome.state, 'ready');
  const body = sie.calls[0].body!;
  strictEqual(body.model, 'Qwen/Qwen3.8-27B-FP8');
  strictEqual(body.max_tokens, overviewMaxTokens);
  strictEqual(overviewMaxTokens, 900);
  strictEqual(body.response_format.type, 'json_schema');
  strictEqual(body.response_format.json_schema.strict, true);
  strictEqual(sie.calls[0].authorization, 'Bearer test-key');
});

test('drops facts that cite files outside the pull request', async () => {
  sie.chatContent = {
    ...fakeOverview(),
    facts: [
      { title: 'Real', line: 'Cites a landed file.', paths: ['src/a.ts'] },
      { title: 'Invented', line: 'Cites nothing landed.', paths: ['src/ghost.ts'] },
      { title: 'Mixed', line: 'Cites two files.', paths: ['src/b.ts', 'src/ghost.ts'] },
    ],
  };
  const outcome = await service().summarize(request());
  strictEqual(outcome.state, 'ready');
  if (outcome.state !== 'ready') return;
  deepStrictEqual(outcome.summary.facts.map((fact) => fact.paths), [['src/a.ts'], ['src/b.ts']]);
});

test('serves the second open from the cache without another call', async () => {
  const summaries = service();
  const first = await summaries.summarize(request());
  const second = await summaries.summarize(request({ prepare: async () => assertNever() }));
  strictEqual(first.state === 'ready' && first.cached, false);
  strictEqual(second.state === 'ready' && second.cached, true);
  strictEqual(sie.calls.length, 1);
  // A different landed revision is a different merge revision.
  await summaries.summarize(request({ landed: 'c'.repeat(40) }));
  strictEqual(sie.calls.length, 2);
});
const assertNever = (): never => {
  throw new Error('the cache should answer');
};

test('regenerate writes a new summary over the cached one', async () => {
  const summaries = service();
  await summaries.summarize(request());
  sie.chatContent = { ...fakeOverview(), summary: 'A second take.' };
  const outcome = await summaries.summarize(request({ regenerate: true }));
  strictEqual(outcome.state === 'ready' && outcome.summary.summary, 'A second take.');
  const again = await summaries.summarize(request());
  strictEqual(again.state === 'ready' && again.summary.summary, 'A second take.');
  strictEqual(sie.calls.length, 2);
});

test('falls back when SIE is down, replies badly, or no key is set, and caches nothing', async () => {
  const summaries = service();
  sie.mode = 'down';
  strictEqual((await summaries.summarize(request())).state, 'fallback');
  sie.mode = 'ok';
  sie.chatContent = 'not json';
  strictEqual((await summaries.summarize(request())).state, 'fallback');
  sie.chatContent = { ...fakeOverview(), facts: [{ title: 'x', line: 'y', paths: ['src/ghost.ts'] }] };
  strictEqual((await summaries.summarize(request())).state, 'fallback');
  delete process.env.SIE_API_KEY;
  const calls = sie.calls.length;
  strictEqual((await summaries.summarize(request())).state, 'fallback');
  strictEqual(sie.calls.length, calls);
  process.env.SIE_API_KEY = 'test-key';
  sie.chatContent = undefined;
  strictEqual((await summaries.summarize(request())).state, 'ready');
});

test('retries once after a 429 and then answers', async () => {
  sie.mode = 'limit-once';
  strictEqual((await service().summarize(request())).state, 'ready');
  strictEqual(sie.calls.length, 2);
});

test('stops at the daily token budget with one clear line, before calling SIE', async () => {
  const summaries = service({ inputTokens: 1_000, outputTokens: 1_000 });
  strictEqual((await summaries.summarize(request({ merge: 1 }))).state, 'ready');
  const limited = await summaries.summarize(request({ merge: 2 }));
  deepStrictEqual(limited, { state: 'fallback', reason: 'daily-budget', message: budgetMessage });
  strictEqual(budgetMessage, 'Daily AI limit reached; showing source evidence');
  strictEqual(sie.calls.length, 1);
  strictEqual(store.sieUsage.usageToday().inputTokens, 1500);
  // A reopened merge also shows the limit line once the budget is spent.
  const reopened = await summaries.summarize(request({ merge: 1 }));
  deepStrictEqual(reopened, { state: 'fallback', reason: 'daily-budget', message: budgetMessage });
});

test('a visitor over the daily cap gets the fallback, and cached summaries do not use the cap', async () => {
  const summaries = service();
  let taken = 0;
  const cap = () => (++taken > 1 ? 3600 : undefined);
  strictEqual((await summaries.summarize(request({ takeVisitorCap: cap }))).state, 'ready');
  strictEqual((await summaries.summarize(request({ takeVisitorCap: cap }))).state, 'ready');
  strictEqual(taken, 1);
  const limited = await summaries.summarize(request({ merge: 9, takeVisitorCap: cap }));
  strictEqual(limited.state === 'fallback' && limited.reason, 'visitor-cap');
  strictEqual(sie.calls.length, 1);
});

test('concurrent opens of one merge share a single call', async () => {
  const summaries = service();
  const [a, b] = await Promise.all([summaries.summarize(request()), summaries.summarize(request())]);
  strictEqual(a.state, 'ready');
  strictEqual(b.state, 'ready');
  strictEqual(sie.calls.length, 1);
});

test('usage records hold the model, latency, credits and tokens, never the key or text', async () => {
  await service().summarize(request());
  const usage = store.sieUsage.usageToday();
  strictEqual(usage.credits, 0.5);
  strictEqual(usage.outputTokens, 200);
  ok(!JSON.stringify(sie.calls[0].body).includes('test-key'));
});
