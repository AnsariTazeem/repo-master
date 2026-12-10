import { strictEqual } from 'node:assert/strict';
import { test } from 'node:test';
import { createApp } from '../src/server/app.ts';
import { openStore } from '../src/server/store/index.ts';

test('adds up the credits charged per day and keeps days apart', () => {
  const store = openStore(':memory:', []);
  const day = Date.UTC(2030, 0, 5, 12);
  store.sieUsage.record({ model: 'a', operation: 'encode', latencyMs: 10, creditsCharged: 0.5, ok: true });
  strictEqual(store.sieUsage.creditsToday(), 0.5);
  strictEqual(store.sieUsage.creditsToday(day), 0);
  store.close();
});

test('the health report shows the credits charged today', async () => {
  const store = openStore(':memory:', []);
  const app = createApp({ store, sieUsage: store.sieUsage });
  strictEqual((await app.inject('/api/health')).json().sie.creditsToday, 0);
  store.sieUsage.record({ model: 'm', operation: 'score', latencyMs: 3, creditsCharged: 1.25, ok: true });
  store.sieUsage.record({ model: 'm', operation: 'score', latencyMs: 3, creditsCharged: 0.25, ok: false });
  strictEqual((await app.inject('/api/health')).json().sie.creditsToday, 1.5);
  await app.close();
  store.close();
});

test('the health report works without a usage record', async () => {
  const app = createApp({});
  strictEqual((await app.inject('/api/health')).json().sie.creditsToday, 0);
  await app.close();
});
