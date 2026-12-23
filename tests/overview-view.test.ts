import { deepStrictEqual, strictEqual } from 'node:assert/strict';
import { test } from 'node:test';
import { initiallyOpenGroups, overviewBudget, visibleItems } from '../src/client/overview-view.ts';

test('keeps every group open for a small merge', () => {
  deepStrictEqual([...initiallyOpenGroups([{ id: 'source', count: 2 }, { id: 'changesets', count: 1 }])], ['source', 'changesets']);
  deepStrictEqual([...initiallyOpenGroups([])], []);
});

test('collapses a group over the per-group budget', () => {
  const open = initiallyOpenGroups([{ id: 'source', count: overviewBudget.groupFiles + 1 }, { id: 'docs', count: 2 }]);
  deepStrictEqual([...open], ['docs']);
});

test('collapses later groups once the total budget is used', () => {
  const groups = [
    { id: 'source', count: 8 },
    { id: 'tests', count: 8 },
    { id: 'docs', count: 8 },
    { id: 'config', count: 1 },
  ];
  deepStrictEqual([...initiallyOpenGroups(groups)], ['source', 'tests', 'docs']);
  deepStrictEqual([...initiallyOpenGroups([{ id: 'other', count: 451 }])], []);
  });

test('limits listed items until expanded', () => {
  const items = [1, 2, 3, 4, 5];
  deepStrictEqual(visibleItems(items, 3, false), { shown: [1, 2, 3], hidden: 2 });
  deepStrictEqual(visibleItems(items, 3, true), { shown: items, hidden: 0 });
  strictEqual(visibleItems(items, 5, false).hidden, 0);
});

test('stat row lists the values the report carries', async () => {
  const { overviewStats } = await import('../src/client/overview-view.ts');
  const stats = overviewStats({ author: 'ada', mergedAt: '2026-06-19T10:00:00Z', changedFiles: 3, additions: 12, deletions: 4, languages: ['TypeScript', 'Markdown'] });
  deepStrictEqual(stats.map((stat) => `${stat.label}=${stat.value}`), ['Author=ada', 'Merged=Jun 19, 2026', 'Files=3', 'Additions=+12', 'Deletions=−4', 'Languages=TypeScript, Markdown']);
});

test('stat row leaves out values that are not recorded', async () => {
  const { overviewStats } = await import('../src/client/overview-view.ts');
  deepStrictEqual(overviewStats({ changedFiles: 1, languages: [] }).map((stat) => stat.label), ['Files']);
});

test('summarises a merge in plain language from the report numbers', async () => {
  const { overviewSummary } = await import('../src/client/overview-view.ts');
  const text = overviewSummary({
    changedFiles: 3,
    additions: 12,
    deletions: 1,
    languages: ['TypeScript', 'Markdown'],
    groups: [{ label: 'Source', count: 2 }, { label: 'Docs', count: 1 }, { label: 'Tests', count: 0 }],
    symbols: [{ symbols: [1, 2] }],
  });
  strictEqual(
    text,
    'This merge changed 3 files: 2 source and 1 docs. It adds 12 lines and removes 1 line. Languages touched: TypeScript and Markdown. 2 symbols changed in the indexed source.',
  );
  strictEqual(overviewSummary({ changedFiles: 0, languages: [], groups: [], symbols: [] }), 'This merge changed no files.');
  strictEqual(overviewSummary({ changedFiles: 0, languages: [], groups: [], symbols: [] }, true), 'The submitted patch changed no files.');
  strictEqual(
    overviewSummary({ changedFiles: 1, languages: [], groups: [{ label: 'Source', count: 1 }], symbols: [] }),
    'This merge changed 1 file.',
  );
});
