import { deepStrictEqual, strictEqual } from 'node:assert/strict';
import { test } from 'node:test';
import { createApp } from '../src/server/app.ts';
import type { RateLimitSettings } from '../src/server/http/rate-limit.ts';
import { openStore } from '../src/server/store/index.ts';
import { visitorCookieName } from '../src/server/visitors/index.ts';

const alice = 'AAAAAAAAAAAAAAAAAAAAAA';
const bob = 'BBBBBBBBBBBBBBBBBBBBBB';

function setup(context: { after(fn: () => void): void }, limits: RateLimitSettings) {
  const clock = { time: 1_000_000 };
  const store = openStore(':memory:', []);
  const app = createApp({ store, visitors: store, limits: { ...limits, now: () => clock.time } });
  context.after(() => {
    void app.close();
    store.close();
  });
  const as = (visitor: string) => ({ cookie: `${visitorCookieName}=${visitor}` });
  const chat = (visitor: string) => app.inject({ method: 'POST', url: '/api/chat', headers: as(visitor), payload: { repository: 'acme/app', question: 'hi' } });
  const overview = (visitor: string) => app.inject({ url: '/api/repositories/acme/app/merges/1/overview', headers: as(visitor) });
  return { clock, chat, overview };
}

test('caps chat messages per visitor per day on top of the per-minute limit', async (context) => {
  const { clock, chat } = setup(context, { chatPerDay: 2, chatPerMinute: 100 });
  strictEqual((await chat(alice)).statusCode, 404);
  strictEqual((await chat(alice)).statusCode, 404);
  const limited = await chat(alice);
  strictEqual(limited.statusCode, 429);
  strictEqual(limited.headers['retry-after'], '86400');
  deepStrictEqual(Object.keys(limited.json()).sort(), ['error', 'retryAfterSeconds']);
  strictEqual((await chat(bob)).statusCode, 404);
  clock.time += 86_400_000;
  strictEqual((await chat(alice)).statusCode, 404);
});

test('caps generated overviews per visitor per day', async (context) => {
  const { overview, chat } = setup(context, { overviewPerDay: 1 });
  strictEqual((await overview(alice)).statusCode, 404);
  strictEqual((await overview(alice)).statusCode, 429);
  strictEqual((await overview(bob)).statusCode, 404);
  strictEqual((await chat(alice)).statusCode, 404);
});

test('the per-minute limit still applies when the daily cap is not reached', async (context) => {
  const { chat } = setup(context, { chatPerDay: 50, chatPerMinute: 1 });
  strictEqual((await chat(alice)).statusCode, 404);
  strictEqual((await chat(alice)).statusCode, 429);
});
