import { deepStrictEqual, ok, strictEqual } from 'node:assert/strict';
import { test } from 'node:test';
import { createApp } from '../src/server/app.ts';
import { parseLimit, parseTrustProxy, type RateLimitSettings } from '../src/server/http/rate-limit.ts';

function setup(context: { after(fn: () => void): void }, limits: RateLimitSettings) {
  const clock = { time: 1_000_000 };
  const app = createApp({ catalog: [], limits: { ...limits, now: () => clock.time } });
  context.after(() => app.close());
  const chat = (headers: Record<string, string> = {}) =>
    app.inject({ method: 'POST', url: '/api/chat', headers, payload: { repository: 'acme/app', question: 'hi' } });
  const add = (headers: Record<string, string> = {}) => app.inject({ method: 'POST', url: '/api/repositories', headers, payload: {} });
  return { clock, chat, add, app };
}

test('limits chat per minute with Retry-After and recovers after the window', async (context) => {
  const { clock, chat } = setup(context, { chatPerMinute: 2 });
  strictEqual((await chat()).statusCode, 404);
  clock.time += 10_000;
  strictEqual((await chat()).statusCode, 404);
  const limited = await chat();
  strictEqual(limited.statusCode, 429);
  strictEqual(limited.headers['retry-after'], '50');
  deepStrictEqual(Object.keys(limited.json()).sort(), ['error', 'retryAfterSeconds']);
  clock.time += 50_000;
  strictEqual((await chat()).statusCode, 404);
});

test('limits retrieve with the chat allowance', async (context) => {
  const { app, chat } = setup(context, { chatPerMinute: 1 });
  strictEqual((await chat()).statusCode, 404);
  const response = await app.inject({ method: 'POST', url: '/api/retrieve', payload: { repository: 'acme/app', question: 'hi' } });
  strictEqual(response.statusCode, 429);
});

test('limits imports per hour independently of chat', async (context) => {
  const { clock, add, chat } = setup(context, { importPerHour: 1, chatPerMinute: 5 });
  strictEqual((await add()).statusCode, 501);
  const limited = await add();
  strictEqual(limited.statusCode, 429);
  strictEqual(limited.headers['retry-after'], '3600');
  strictEqual((await chat()).statusCode, 404);
  clock.time += 3_600_000;
  strictEqual((await add()).statusCode, 501);
});

test('ignores the proxy header unless a proxy is trusted', async (context) => {
  const { chat } = setup(context, { chatPerMinute: 1 });
  strictEqual((await chat({ 'x-forwarded-for': '9.9.9.1' })).statusCode, 404);
  strictEqual((await chat({ 'x-forwarded-for': '9.9.9.2' })).statusCode, 429);
});

test('tells clients apart by the trusted proxy header', async (context) => {
  const { chat } = setup(context, { chatPerMinute: 1, trustProxy: 'x-forwarded-for' });
  strictEqual((await chat({ 'x-forwarded-for': '1.1.1.1, 9.9.9.1' })).statusCode, 404);
  strictEqual((await chat({ 'x-forwarded-for': '8.8.8.8, 9.9.9.2' })).statusCode, 404);
  strictEqual((await chat({ 'x-forwarded-for': '1.1.1.1, 9.9.9.1' })).statusCode, 429);
});

test('reads settings from environment values', () => {
  strictEqual(parseLimit('15'), 15);
  strictEqual(parseLimit(''), undefined);
  strictEqual(parseLimit('-1'), undefined);
  strictEqual(parseTrustProxy('true'), 'x-forwarded-for');
  strictEqual(parseTrustProxy('CF-Connecting-IP'), 'cf-connecting-ip');
  strictEqual(parseTrustProxy('false'), undefined);
  ok(parseTrustProxy('bad header') === undefined);
});
