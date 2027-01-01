import { deepStrictEqual, strictEqual } from 'node:assert/strict';
import { test } from 'node:test';
import { RequestFailure } from '../src/client/limits.ts';
import { inlineSegments, citationImpact, citationLabel, citationsForAnswer, errorMessage, stripCitationMarkers, submitsOnKey } from '../src/client/chat-view.ts';

import { parseMarkdown } from '../src/client/markdown.ts';

const base = { path: 'src/a.ts', startLine: 4, endLine: 9, shortRevision: '1a2b3c4' };

test('labels a citation with its path, line range and short revision', () => {
  strictEqual(citationLabel(base), 'src/a.ts:4-9 @ 1a2b3c4');
  strictEqual(citationLabel({ ...base, endLine: 4 }), 'src/a.ts:4 @ 1a2b3c4');
});

test('focuses the impact path only for citations that lie on one', () => {
  strictEqual(citationImpact({}), undefined);
  deepStrictEqual(citationImpact({ impact: { endpoint: 'symbol:a#f' } }), { endpoint: 'symbol:a#f' });
  deepStrictEqual(citationImpact({ impact: { endpoint: 'symbol:a#f', dependent: 'symbol:b#g' } }), { endpoint: 'symbol:a#f', dependent: 'symbol:b#g' });
});

test('removes trailing citation markers from a sentence', () => {
  strictEqual(stripCitationMarkers('F in a.ts (lines 1-3) changed in this merge. [1][2]'), 'F in a.ts (lines 1-3) changed in this merge.');
});

test('submits on plain Enter only, not Shift+Enter or while composing', () => {
  strictEqual(submitsOnKey('Enter', false, false), true);
  strictEqual(submitsOnKey('Enter', true, false), false);
  strictEqual(submitsOnKey('Enter', false, true), false);
  strictEqual(submitsOnKey('a', false, false), false);
});

test('shows the server message for a failed question but not for a network error', () => {
  strictEqual(errorMessage(new RequestFailure('Too many questions. Try again in 30 seconds.')), 'Too many questions. Try again in 30 seconds.');
  strictEqual(errorMessage(new TypeError('Failed to fetch')), undefined);
  strictEqual(errorMessage(undefined), undefined);
});

test('splits inline code spans from plain text', () => {
  deepStrictEqual(inlineSegments('Calls `run()` then `stop`.'), [
    { text: 'Calls ', code: false },
    { text: 'run()', code: true },
    { text: ' then ', code: false },
    { text: 'stop', code: true },
    { text: '.', code: false },
  ]);
  deepStrictEqual(inlineSegments('no code'), [{ text: 'no code', code: false }]);
  deepStrictEqual(inlineSegments('open ` only'), [{ text: 'open ` only', code: false }]);
  deepStrictEqual(inlineSegments(''), []);
});

test('attributes Sources to rendered citation markers, not literal code indexes', () => {
  const citations = [{ id: 1 }, { id: 2 }, { id: 3 }, { id: 4 }, { id: 5 }, { id: 6 }, { id: 7 }, { id: 8 }];
  const blocks = parseMarkdown([
    '## Heading [4]',
    '',
    'See [2] and `values[1]` or **[3]** and *[4]*; [1](https://example.com).',
    '',
    '- List [5]',
    '  - Nested [6]',
    '',
    '> Quote [7]',
    '',
    '| Header | Evidence |',
    '|---|---|',
    '| [8] | [2] |',
    '',
    '```ts',
    'const x = values[1];',
    '```',
    '',
    'Unknown [99].',
  ].join('\n'));
  deepStrictEqual(citationsForAnswer(blocks, citations, 'model'), citations.slice(1));
  deepStrictEqual(citationsForAnswer(parseMarkdown('See [2] and [2].'), citations, 'evidence'), [citations[1]]);
});

test('preserves the existing fallback only when no available rendered citation is referenced', () => {
  const citations = Array.from({ length: 8 }, (_, index) => ({ id: index + 1 }));
  const blocks = parseMarkdown('Literal `values[1]` plus unknown [99].');
  deepStrictEqual(citationsForAnswer(blocks, citations, 'model'), []);
  deepStrictEqual(citationsForAnswer(blocks, citations, 'evidence'), citations.slice(0, 6));
  deepStrictEqual(citationsForAnswer(blocks, [], 'model'), []);
});
