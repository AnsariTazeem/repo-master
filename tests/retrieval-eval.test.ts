import { deepStrictEqual, ok, strictEqual } from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterEach, beforeEach, test } from 'node:test';
import { evaluateRanker, type EvalCase } from '../src/server/retrieval/evaluate.ts';
import { startFakeSie } from './support/fake-sie.ts';
import { compareLabeled, formatComparison, formatRecallSummary, hybridFallsBehind } from '../src/server/retrieval/compare.ts';
import { evaluateFixture } from '../scripts/eval-retrieval-fixture.ts';

const cases = JSON.parse(readFileSync(resolve(import.meta.dirname, '../scripts/retrieval-eval-cases.json'), 'utf8')) as EvalCase[];
const saved = process.env.SIE_API_KEY;
beforeEach(() => delete process.env.SIE_API_KEY);
afterEach(() => {
  if (saved === undefined) delete process.env.SIE_API_KEY;
  else process.env.SIE_API_KEY = saved;
});

test('the baseline report has per-question numerators and denominators', async () => {
  const report = await evaluateRanker(cases, 'baseline');
  strictEqual(report.questions.length, 6);
  strictEqual(report.required, report.questions.reduce((sum, item) => sum + item.required, 0));
  strictEqual(report.recallAt3, report.found / report.required);
  ok(report.questions.every((item) => item.found <= item.required && item.status === 'ok' && item.ranker === 'baseline'));
});

test('the sie report scores the same questions through the reranker', async () => {
  process.env.SIE_API_KEY = 'test-secret-value';
  const first = cases[0].questions[2];
  const report = await evaluateRanker(cases.slice(0, 1), 'sie', {
    fetch: async (_url, init) => {
      const { items } = JSON.parse(String((init as RequestInit).body)) as { items: Array<{ id: string }> };
      const ids = ['upload.validate', ...items.map((item) => item.id).filter((id) => id !== 'upload.validate')];
      return new Response(JSON.stringify({ scores: ids.map((item_id, rank) => ({ item_id, score: 100 - rank, rank })) }));
    },
  });
  const result = report.questions.find((item) => item.id === first.id)!;
  deepStrictEqual([result.found, result.required, result.ranker], [1, 1, 'sie']);
  deepStrictEqual(result.top3[0], 'upload.validate');
});

test('the sie command exits with a clear message when the key is absent', () => {
  const env = { ...process.env };
  delete env.SIE_API_KEY;
  const run = spawnSync(process.execPath, ['scripts/eval-retrieval.ts', '--ranker', 'sie'], { encoding: 'utf8', env });
  strictEqual(run.status, 1);
  ok(run.stderr.includes('SIE_API_KEY'));
});

test('the baseline command prints recall@3', () => {
  const env = { ...process.env };
  delete env.SIE_API_KEY;
  const out = execFileSync(process.execPath, ['scripts/eval-retrieval.ts'], { encoding: 'utf8', env });
  ok(/baseline: recall@3 \d+\/\d+/.test(out));
});

test('the labeled questions run over the same candidate pool for both rankers and compare one row per question', async () => {
  process.env.SIE_API_KEY = 'test-secret-value';
  const sent: string[][] = [];
  const baseline = await evaluateFixture({ ranker: 'baseline', maxQuestions: 4 });
  const sie = await evaluateFixture({
    ranker: 'sie',
    maxQuestions: 4,
    rerank: {
      maxRetries: 0,
      fetch: async (_url, init) => {
        const { items } = JSON.parse(String((init as RequestInit).body)) as { items: Array<{ id: string }> };
        sent.push(items.map((item) => item.id).sort());
        return new Response(JSON.stringify({ scores: items.map((item, index) => ({ item_id: item.id, score: -index })) }));
      },
    },
  });
  strictEqual(baseline.questions.length, 4);
  strictEqual(sie.questions.length, 4);
  ok(sie.questions.every((item) => item.ranker.used === 'sie' && item.ranker.status === 'ok'));
  ok(baseline.questions.every((item) => item.ranker.used === 'baseline'));
  deepStrictEqual(sent, sie.questions.map((item) => item.pool));
  deepStrictEqual(sie.questions.map((item) => item.pool), baseline.questions.map((item) => item.pool));
  ok(baseline.questions.every((item) => item.found <= item.required && item.recallAt3 === item.found / item.required));

  const comparison = compareLabeled(baseline, sie);
  deepStrictEqual(comparison.rows.map((row) => row.id), baseline.questions.map((item) => item.id));
  ok(comparison.rows.every((row) => row.samePool && row.sieStatus === 'ok'));
  ok(formatComparison(comparison).split('\n').length === comparison.rows.length + 2);
});

test('the recall summary lists lexical, rerank only and hybrid, and flags a hybrid result behind rerank only', () => {
  const summary = { lexical: { found: 6, required: 13 }, rerank: { found: 9, required: 13 }, hybrid: { found: 10, required: 13 } };
  const lines = formatRecallSummary(summary).split('\n');
  deepStrictEqual(lines, [
    'recall@3 over the labeled questions',
    'lexical         6/13 = 0.462',
    'rerank only     9/13 = 0.692',
    'hybrid + rerank 10/13 = 0.769',
  ]);
  strictEqual(hybridFallsBehind(summary), false);
  strictEqual(hybridFallsBehind({ ...summary, hybrid: { found: 8, required: 13 } }), true);
  strictEqual(hybridFallsBehind({ lexical: summary.lexical }), false);
  ok(formatRecallSummary({ lexical: summary.lexical }).includes('not measured'));
});

test('the hybrid ranker embeds each landed revision once and scores the labeled questions with semantic search', async () => {
  process.env.SIE_API_KEY = 'test-secret-value';
  const sie = await startFakeSie();
  try {
    const options = { baseUrl: sie.url, sleep: async () => {}, maxRetries: 0 };
    const hybrid = await evaluateFixture({ ranker: 'hybrid', maxQuestions: 2, rerank: options, embed: options });
    strictEqual(hybrid.ranker, 'hybrid');
    strictEqual(hybrid.questions.length, 2);
    ok(hybrid.questions.every((item) => item.hybrid === true && item.ranker.used === 'sie'));
    ok(sie.calls.some((call) => call.operation === 'encode' && call.model === 'BAAI/bge-m3'));
    ok(sie.calls.some((call) => call.operation === 'score'));
  } finally {
    await sie.close();
  }
});
