import { deepStrictEqual, ok, strictEqual } from 'node:assert/strict';
import { afterEach, beforeEach, test } from 'node:test';
import { callSie, type SieUsageEntry } from '../src/server/sie/index.ts';
import { startFakeSie, type FakeSie } from './support/fake-sie.ts';

const secret = 'test-secret-value';
let sie: FakeSie;
const saved = process.env.SIE_API_KEY;
beforeEach(async () => {
  process.env.SIE_API_KEY = secret;
  sie = await startFakeSie();
});
afterEach(async () => {
  if (saved === undefined) delete process.env.SIE_API_KEY;
  else process.env.SIE_API_KEY = saved;
  await sie.close();
});

const usageLog = () => {
  const entries: SieUsageEntry[] = [];
  return { entries, record: (entry: SieUsageEntry) => void entries.push(entry) };
};
const noSleep = async () => {};

test('records model, latency and credits for every call without the key or the text', async () => {
  const usage = usageLog();
  const result = await callSie('encode', 'BAAI/bge-m3', { items: [{ text: 'private question text' }] }, { baseUrl: sie.url, usage });
  strictEqual(result.status, 'ok');
  strictEqual(usage.entries.length, 1);
  strictEqual(usage.entries[0].model, 'BAAI/bge-m3');
  strictEqual(usage.entries[0].creditsCharged, 0.5);
  ok(usage.entries[0].latencyMs >= 0);
  ok(!JSON.stringify(usage.entries).includes(secret));
  ok(!JSON.stringify(usage.entries).includes('private question'));
  strictEqual(sie.calls[0].authorization, `Bearer ${secret}`);
});

test('retries once after a 429 and honours the retry delay', async () => {
  sie.mode = 'limit-once';
  const delays: number[] = [];
  const result = await callSie('encode', 'm', { items: [{ text: 'a' }] }, { baseUrl: sie.url, sleep: async (ms) => void delays.push(ms) });
  strictEqual(result.status, 'ok');
  strictEqual(sie.calls.length, 2);
  deepStrictEqual(delays, [2000]);
});

test('gives up after one retry when SIE stays down and still records the call', async () => {
  sie.mode = 'down';
  const usage = usageLog();
  const result = await callSie('encode', 'm', { items: [{ text: 'a' }] }, { baseUrl: sie.url, sleep: noSleep, usage });
  deepStrictEqual(result, { status: 'unavailable', reason: 'SIE responded with status 503' });
  strictEqual(sie.calls.length, 2);
  strictEqual(usage.entries.length, 1);
  strictEqual(usage.entries[0].ok, false);
});

test('reports unavailable without a key and sends nothing', async () => {
  delete process.env.SIE_API_KEY;
  deepStrictEqual(await callSie('encode', 'm', {}, { baseUrl: sie.url }), { status: 'unavailable', reason: 'SIE_API_KEY is not set' });
  strictEqual(sie.calls.length, 0);
});
