import { deepStrictEqual, strictEqual } from 'node:assert/strict';
import { test } from 'node:test';
import { parseRepositoryInput } from '../src/client/repository-input.ts';

test('accepts owner/name and GitHub URLs', () => {
  const expected = { ok: true, url: 'https://github.com/acme/app', id: 'acme/app' };
  deepStrictEqual(parseRepositoryInput('acme/app'), expected);
  deepStrictEqual(parseRepositoryInput(' https://github.com/acme/app/ '), expected);
  deepStrictEqual(parseRepositoryInput('github.com/acme/app'), expected);
  deepStrictEqual(parseRepositoryInput('http://github.com/acme/app'), expected);
});

test('accepts a .git suffix, trailing paths, query strings and www', () => {
  const expected = { ok: true, url: 'https://github.com/acme/app', id: 'acme/app' };
  for (const value of [
    'acme/app.git',
    'https://github.com/acme/app.git',
    'github.com/acme/app/tree/main/src',
    'https://www.github.com/acme/app?tab=readme#top',
  ]) {
    deepStrictEqual(parseRepositoryInput(value), expected, value);
  }
});

test('rejects empty, extra-path and foreign input', () => {
  for (const value of ['', 'acme', 'https://example.com/acme/app', 'acme/app/pull/1', 'https://github.com/acme', '-x/app']) {
    strictEqual(parseRepositoryInput(value).ok, false, value);
  }
});

test('preserves the exact PR on GitHub pull links, including tabs and anchors', () => {
  const expected = { ok: true, url: 'https://github.com/acme/app', id: 'acme/app', pullNumber: 42 };
  for (const value of [
    'https://github.com/acme/app/pull/42',
    'https://www.github.com/acme/app/pull/42/',
    'github.com/acme/app/pull/42/files?diff=split#discussion_r1',
    'https://github.com/acme/app/pull/42/commits/abc',
  ]) deepStrictEqual(parseRepositoryInput(value), expected, value);
});

test('never converts an invalid pull link into a repo-only open', () => {
  for (const tail of ['', '/', '/0', '/-1', '/2.5', '/3oops', '/9007199254740992', '//9']) {
    strictEqual(parseRepositoryInput(`https://github.com/acme/app/pull${tail}`).ok, false, tail);
  }
});
