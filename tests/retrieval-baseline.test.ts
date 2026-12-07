import { deepStrictEqual } from 'node:assert/strict';
import { test } from 'node:test';
import { baselineOrder, terms } from '../src/server/retrieval/baseline.ts';

test('splits identifiers into lowercase terms', () => {
  deepStrictEqual(terms('useOpenRoom retry_count'), ['use', 'open', 'room', 'retry', 'count']);
});

test('orders candidates by keyword relevance and keeps every candidate once', () => {
  const candidates = [
    { id: 'a', text: 'render the sidebar' },
    { id: 'b', text: 'retry upload after a failure; retry limit' },
    { id: 'c', text: 'upload file' },
  ];
  deepStrictEqual(baselineOrder(candidates, 'Where does the upload retry?'), ['b', 'c', 'a']);
});

test('keeps the original order when nothing matches', () => {
  const candidates = [{ id: 'x', text: 'one' }, { id: 'y', text: 'two' }];
  deepStrictEqual(baselineOrder(candidates, 'unrelated'), ['x', 'y']);
  deepStrictEqual(baselineOrder([], 'anything'), []);
});
