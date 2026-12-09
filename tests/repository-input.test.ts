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

test('rejects empty, extra-path and foreign input', () => {
  for (const value of ['', 'acme', 'https://example.com/acme/app', 'https://github.com/acme/app/pull/1', 'acme/app.git', '-x/app']) {
    strictEqual(parseRepositoryInput(value).ok, false, value);
  }
});
