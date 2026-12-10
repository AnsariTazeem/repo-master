import { strictEqual } from 'node:assert/strict';
import { test } from 'node:test';
import { shortRevision } from '../src/client/format.ts';

test('revisions are shown with seven characters', () => {
  strictEqual(shortRevision('096b993ac674a676a7a6d169f45d5c157f1872db'), '096b993');
});
