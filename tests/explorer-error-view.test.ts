import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

const navigation = readFileSync(new URL('../src/client/panels/navigation.tsx', import.meta.url), 'utf8');
const entry = readFileSync(new URL('../src/client/main.tsx', import.meta.url), 'utf8');

test('a failed tree read shows an error with a retry button', () => {
  const failed = navigation.slice(navigation.indexOf("head.state === 'error'"), navigation.indexOf('if (!head.value)'));
  assert.match(failed, /could not be loaded/);
  assert.match(failed, /Retry/);
  assert.match(failed, /onClick=\{onRetry\}/);
  assert.doesNotMatch(failed, /wait for the import/);
});

test('retrying reloads the head revision', () => {
  assert.match(entry, /onRetry=\{\(\) => setHeadAttempt/);
  assert.match(entry, /head:\$\{repository\?\.id\}:\$\{repository\?\.status\}:\$\{headAttempt\}/);
});
