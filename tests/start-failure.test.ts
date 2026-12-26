import { strictEqual } from 'node:assert/strict';
import { test } from 'node:test';
import { classifyStartFailure, repositoryFailureMessage } from '../src/client/start-failure.ts';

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

test('a temporary visibility-check outage gives a manual retry, not a rate-limit or private-repository warning', () => {
  const reason = 'GitHub could not confirm that the repository is public. Try again later.';
  const message = repositoryFailureMessage(503, '60', reason);
  const failure = classifyStartFailure(message, 7);
  strictEqual(failure.title, 'Could not verify public access');
  strictEqual(failure.detail, 'GitHub could not confirm that the repository is public. Try again in 1 minute.');
  strictEqual(repositoryFailureMessage(503, null, reason), reason);
  strictEqual(repositoryFailureMessage(503, 'bad', reason), reason);
  strictEqual(repositoryFailureMessage(503, '60', 'Storage is unavailable.'), 'Storage is unavailable.');
  strictEqual(classifyStartFailure(repositoryFailureMessage(429, '60', 'Rate limit reached.')).kind, 'rate-limit');
});

test('the repository visibility quota warning gives one retry instruction', () => {
  const reason = 'The GitHub API rate limit was reached. Try again later to verify the repository is public.';
  const failure = classifyStartFailure(repositoryFailureMessage(429, '90', reason));
  strictEqual(failure.kind, 'rate-limit');
  strictEqual(failure.title, 'Could not verify public access');
  strictEqual(failure.detail, 'GitHub reached its request limit while verifying public access. Try again in 2 minutes.');
  strictEqual(classifyStartFailure(repositoryFailureMessage(429, null, reason)).detail,
    'GitHub reached its request limit while verifying public access. Try again later.');
});


test('storage capacity gives a separate retry message without revealing internal disk amounts', () => {
  const message = repositoryFailureMessage(507, '60', 'Server storage capacity is temporarily unavailable.');
  strictEqual(message, 'Server storage capacity is temporarily unavailable. Retry after at least 1 minute.');
  const failure = classifyStartFailure(message, 70);
  strictEqual(failure.kind, 'storage-capacity');
  strictEqual(failure.detail, message);
  strictEqual(classifyStartFailure(repositoryFailureMessage(507, null, 'internal disk limit 123456789')).detail,
    'Server storage capacity is temporarily unavailable.');
});
