import { ok } from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

test('the app module only assembles the server', () => {
  const lines = readFileSync('src/server/app.ts', 'utf8').split('\n').length;
  ok(lines < 200, `app.ts has ${lines} lines`);
});

test('route handlers live in the http module', () => {
  ok(!/app\.(get|post)\b/.test(readFileSync('src/server/app.ts', 'utf8')));
});
