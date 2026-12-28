import { deepStrictEqual, strictEqual } from 'node:assert/strict';
import { test } from 'node:test';
import { createApp } from '../src/server/app.ts';
import { readProcessDiagnostics } from '../src/server/http/process-diagnostics.ts';
import { loadConfig } from '../src/server/config/index.ts';
import { callSie } from '../src/server/sie/index.ts';
import { openStore } from '../src/server/store/index.ts';

test('daily token budget and overview model have defaults and can be set', () => {
  const defaults = loadConfig({});
  strictEqual(defaults.sie.overviewModel, 'Qwen/Qwen3.8-27B-FP8');
  strictEqual(defaults.sie.dailyInputTokens, 2_000_000);
  strictEqual(defaults.sie.dailyOutputTokens, 200_000);
  const custom = loadConfig({ SIE_OVERVIEW_MODEL: 'a/b', SIE_DAILY_INPUT_TOKENS: '100', SIE_DAILY_OUTPUT_TOKENS: '10' });
  strictEqual(custom.sie.overviewModel, 'a/b');
  strictEqual(custom.sie.dailyInputTokens, 100);
  strictEqual(custom.sie.dailyOutputTokens, 10);
});

test('counts tokens per UTC day from each reply and keeps days apart', () => {
  const store = openStore(':memory:', []);
  const day = Date.UTC(2030, 0, 5, 12);
  store.sieUsage.record({ model: 'm', operation: 'chat', latencyMs: 5, creditsCharged: 0.25, ok: true, inputTokens: 1200, outputTokens: 300 });
  store.sieUsage.record({ model: 'm', operation: 'chat', latencyMs: 5, creditsCharged: 0, ok: false });
  deepStrictEqual(store.sieUsage.usageToday(), { credits: 0.25, inputTokens: 1200, outputTokens: 300 });
  deepStrictEqual(store.sieUsage.usageToday(day), { credits: 0, inputTokens: 0, outputTokens: 0 });
  store.close();
});

test('in-process diagnostics show tokens used and the budget left', async () => {
  const store = openStore(':memory:', []);
  const app = createApp({ store, sieUsage: store.sieUsage, sieBudget: { inputTokens: 1000, outputTokens: 100 } });
  store.sieUsage.record({ model: 'm', operation: 'chat', latencyMs: 5, creditsCharged: 0.5, ok: true, inputTokens: 400, outputTokens: 150 });
  const { sie } = readProcessDiagnostics(app);
  strictEqual(sie.creditsToday, 0.5);
  strictEqual(sie.inputTokensToday, 400);
  strictEqual(sie.outputTokensToday, 150);
  deepStrictEqual(sie.remaining, { inputTokens: 600, outputTokens: 0 });
  await app.close();
  store.close();
});

test('a chat call posts to the completions route and records the tokens the reply reports', async (context) => {
  const saved = process.env.SIE_API_KEY;
  process.env.SIE_API_KEY = 'test-key';
  context.after(() => {
    if (saved === undefined) delete process.env.SIE_API_KEY;
    else process.env.SIE_API_KEY = saved;
  });
  const seen: { url?: string; body?: Record<string, unknown> } = {};
  const entries: Array<Record<string, unknown>> = [];
  const result = await callSie('chat', 'm/x', { model: 'm/x', messages: [] }, {
    baseUrl: 'http://sie.test',
    usage: { record: (entry) => entries.push({ ...entry }) },
    fetch: async (url, init) => {
      seen.url = String(url);
      seen.body = JSON.parse(String(init?.body));
      return Response.json({ choices: [], usage: { prompt_tokens: 12, completion_tokens: 3 }, credits_charged: 0.1 });
    },
  });
  strictEqual(result.status, 'ok');
  strictEqual(seen.url, 'http://sie.test/v1/chat/completions');
  strictEqual(entries[0].inputTokens, 12);
  strictEqual(entries[0].outputTokens, 3);
  strictEqual(entries[0].creditsCharged, 0.1);
  strictEqual(JSON.stringify(entries[0]).includes('test-key'), false);
});
