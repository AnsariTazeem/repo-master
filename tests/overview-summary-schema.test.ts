import { deepStrictEqual, ok, strictEqual } from 'node:assert/strict';
import { test } from 'node:test';
import { buildPrompt, parseSummary, promptBudget, summarySchema } from '../src/server/summary/index.ts';
import type { PatchHunk } from '../src/server/merges/index.ts';

const landed = new Set(['src/a.ts', 'src/b.ts']);
const reply = (facts: unknown[]) => ({
  summary: 'Moves retries into the client.',
  facts,
  risk: { level: 'medium', reasons: ['Touches the request path.'] },
  downstream: ['Callers of send()'],
});
const fact = (paths: string[]) => ({ title: 'Retries', line: 'The client retries once.', paths });

test('the request schema asks for a paragraph, 2-4 cited facts, a risk level and downstream calls', () => {
  deepStrictEqual(summarySchema.required, ['summary', 'facts', 'risk', 'downstream']);
  strictEqual(summarySchema.properties.facts.minItems, 2);
  strictEqual(summarySchema.properties.facts.maxItems, 4);
  strictEqual(summarySchema.properties.facts.items.properties.paths.minItems, 1);
  deepStrictEqual(summarySchema.properties.risk.properties.level.enum, ['low', 'medium', 'high']);
});

test('accepts a reply that matches the schema', () => {
  const parsed = parseSummary(reply([fact(['src/a.ts']), fact(['src/b.ts'])]), landed);
  ok(parsed.ok);
  strictEqual(parsed.summary.facts.length, 2);
  strictEqual(parsed.summary.risk.level, 'medium');
  strictEqual(parsed.droppedFacts, 0);
});

test('rejects replies that break the schema', () => {
  const good = reply([fact(['src/a.ts'])]);
  for (const bad of [
    null,
    'text',
    { ...good, summary: '' },
    { ...good, facts: 'none' },
    { ...good, facts: Array.from({ length: 5 }, () => fact(['src/a.ts'])) },
    { ...good, facts: [{ title: 'x', line: 'y' }] },
    { ...good, risk: { level: 'severe', reasons: ['x'] } },
    { ...good, risk: { level: 'low', reasons: [] } },
    { ...good, downstream: [1] },
  ]) {
    strictEqual(parseSummary(bad, landed).ok, false);
  }
});

test('drops facts that cite no landed file and strips cited paths outside the pull request', () => {
  const parsed = parseSummary(reply([fact(['src/a.ts', 'elsewhere/x.ts']), fact(['elsewhere/y.ts']), fact(['src/b.ts'])]), landed);
  ok(parsed.ok);
  deepStrictEqual(parsed.summary.facts.map((entry) => entry.paths), [['src/a.ts'], ['src/b.ts']]);
  strictEqual(parsed.droppedFacts, 1);
});

test('rejects a reply when no fact cites a landed file', () => {
  strictEqual(parseSummary(reply([fact(['nowhere.ts']), fact(['also/none.ts'])]), landed).ok, false);
});

test('the prompt holds the metadata, file list, changed lines and impact, and stays within its budget', () => {
  const hunk: PatchHunk = {
    oldStart: 1, oldLines: 1, newStart: 1, newLines: 1, section: 'send',
    lines: [{ kind: 'remove', oldLine: 1, newLine: null, text: 'old()' }, { kind: 'add', oldLine: null, newLine: 1, text: 'x'.repeat(100_000) }],
  };
  const prompt = buildPrompt({
    repository: 'acme/app',
    merge: { number: 7, title: 'Retry requests', author: 'ana' },
    files: [{ path: 'src/a.ts', status: 'modified' }, { path: 'src/b.ts', status: 'added' }],
    hunks: new Map([['src/a.ts', [hunk]]]),
    impact: { repository: 'acme/app', merge: 7, comparison: { before: 'a', landed: 'b' }, state: 'unavailable', reason: 'not indexed' },
  });
  for (const expected of ['acme/app', '#7: Retry requests', 'modified src/a.ts', 'added src/b.ts', '-old()', 'not indexed', '[trimmed]']) ok(prompt.includes(expected), expected);
  ok(prompt.length <= promptBudget.total + 2_000);
});
