import { strictEqual } from 'node:assert/strict';
import { test } from 'node:test';
import { classifyStartFailure } from '../src/client/start-failure.ts';

test('names not found, rate limit, size limit and other failures', () => {
  strictEqual(classifyStartFailure('Not found on GitHub. The repository must be public.').kind, 'not-found');
  strictEqual(classifyStartFailure('The GitHub API rate limit was reached.').kind, 'rate-limit');
  strictEqual(classifyStartFailure('Too many repository imports from your address. Try again in 10 minutes.').kind, 'rate-limit');
  strictEqual(classifyStartFailure('The repository is larger than the import limit.').kind, 'size-limit');
  strictEqual(classifyStartFailure('This repository is private.').kind, 'private');
  strictEqual(classifyStartFailure('Something broke').kind, 'other');
  strictEqual(classifyStartFailure(undefined).detail, 'The repository could not be opened.');
});

test('preserves pull-request-specific failure details without calling the repository missing', () => {
  const text = 'Pull request #42 has not been merged.';
  strictEqual(classifyStartFailure(text, 42).kind, 'pull-request');
  strictEqual(classifyStartFailure(text, 42).detail, text);
  strictEqual(classifyStartFailure('Pull request #42 not found.', 42).kind, 'pull-request');
  strictEqual(classifyStartFailure('GitHub API rate limit while reading pull request #42.', 42).kind, 'rate-limit');
});
