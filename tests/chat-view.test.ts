import { deepStrictEqual, strictEqual } from 'node:assert/strict';
import { test } from 'node:test';
import { RequestFailure } from '../src/client/limits.ts';
import { citationImpact, citationLabel, errorMessage, stripCitationMarkers, submitsOnKey } from '../src/client/chat-view.ts';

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
