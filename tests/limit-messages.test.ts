import { strictEqual } from 'node:assert/strict';
import { test } from 'node:test';
import { failureMessage, formatWait } from '../src/client/limits.ts';

test('spells out waits in the largest sensible unit', () => {
  strictEqual(formatWait(1), '1 second');
  strictEqual(formatWait(50), '50 seconds');
  strictEqual(formatWait(61), '2 minutes');
  strictEqual(formatWait(3600), '1 hour');
});

test('adds the retry time to a 429 message only', () => {
  strictEqual(failureMessage(429, '600', 'Too many repository imports from your address.', 'x'), 'Too many repository imports from your address. Try again in 10 minutes.');
  strictEqual(failureMessage(429, null, 'Slow down.', 'x'), 'Slow down. Try again later.');
  strictEqual(failureMessage(503, '600', 'The server is full.', 'x'), 'The server is full.');
  strictEqual(failureMessage(500, null, undefined, 'It failed (500).'), 'It failed (500).');
});
