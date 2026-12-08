import { deepStrictEqual, strictEqual } from 'node:assert/strict';
import { test } from 'node:test';
import { backoffDelay, indexingLabel, indexNote, isIndexingState, isIndexPending } from '../src/client/indexing.ts';

test('poll delays grow from one second to a cap of eight', () => {
  deepStrictEqual([0, 1, 2, 3, 4, 10].map(backoffDelay), [1000, 2000, 4000, 8000, 8000, 8000]);
});

test('describes indexing progress and recognises the indexing state', () => {
  strictEqual(indexingLabel({ status: 'inventory-ready' }), 'Waiting for the indexer to start.');
  strictEqual(indexingLabel({ status: 'indexing', progress: { done: 1, total: 4 } }), 'Indexing step 2 of 4.');
  strictEqual(isIndexingState({ state: 'indexing' }), true);
  strictEqual(isIndexingState({ state: 'available' }), false);
  strictEqual(isIndexingState(null), false);
});

test('flags merges that still wait for their index', () => {
  strictEqual(isIndexPending({ index: { status: 'indexing' } }), true);
  strictEqual(isIndexPending({ index: { status: 'inventory-ready' } }), true);
  strictEqual(isIndexPending({ index: { status: 'indexed' } }), false);
  strictEqual(isIndexPending({}), false);
  strictEqual(indexNote({ status: 'failed' }), 'Index failed');
  strictEqual(indexNote({ status: 'indexed' }), undefined);
});
