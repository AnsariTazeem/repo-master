import { deepStrictEqual, equal, match } from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createApp } from '../src/server/app.ts';
import { parseWorkspacePath } from '../src/server/repositories/workspace-route.ts';

test('the static frontend serves recognized workspace addresses on GET and HEAD while keeping API and assets separate', async (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'repo-master-pages-'));
  const html = '<!doctype html><title>Repo Master</title>';
  writeFileSync(join(directory, 'index.html'), html);
  mkdirSync(join(directory, 'assets'));
  writeFileSync(join(directory, 'assets', 'entry.js'), 'export {};');
  const app = createApp({ clientRoot: directory });
  t.after(async () => { await app.close(); rmSync(directory, { recursive: true, force: true }); });

  const root = '/r/Octo/Hello-World';
  const pr = `${root}/pull/20`;
  const file = new URLSearchParams({ file: 'src/preview + notes #1?.ts' }).toString();
  for (const url of [root, root + '/', pr, pr + '/impact', pr + '/diff?' + file]) {
    const response = await app.inject(url);
    equal(response.statusCode, 200, url);
    equal(response.payload, html);
    match(String(response.headers['content-type']), /text\/html/);
    equal(response.headers['cache-control'], 'no-cache');
  }
  const head = await app.inject({ method: 'HEAD', url: pr + '/diff' });
  equal(head.statusCode, 200);
  equal(head.payload, '');
  const asset = await app.inject('/assets/entry.js');
  equal(asset.statusCode, 200);
  equal(asset.payload, 'export {};');
  for (const url of ['/assets/missing.js', '/api/no-such-endpoint', '/elsewhere', root + '/other', pr + '/unknown', root + '/pull/0']) {
    const response = await app.inject(url);
    equal(response.statusCode, 404, url);
    equal(response.payload.includes(html), false);
  }
  equal((await app.inject({ method: 'POST', url: pr })).statusCode, 404);
  const api = await app.inject('/api/health');
  equal(api.statusCode, 200);
  match(String(api.headers['content-type']), /application\/json/);
});

test('the API-only service does not claim browser page addresses', async (t) => {
  const app = createApp();
  t.after(() => app.close());
  equal((await app.inject('/r/Octo/Hello-World/pull/20/impact')).statusCode, 404);
});

test('workspace paths retain GitHub casing and reject ambiguous or malformed addresses', () => {
  const root = '/r/Octo/Hello-World';
  deepStrictEqual(parseWorkspacePath(root + '/'), { repository: 'Octo/Hello-World' });
  deepStrictEqual(parseWorkspacePath(root + '/pull/20'), { repository: 'Octo/Hello-World', merge: 20, report: 'overview' });
  deepStrictEqual(parseWorkspacePath(root + '/pull/20/diff/'), { repository: 'Octo/Hello-World', merge: 20, report: 'diff' });
  for (const pathname of ['/', '/r/Octo', '/r/Octo/o%2Fr', '/r/o/x.git', '/r/o/a b', root + '//', root + '/pull/02',
    root + '/pull/0', root + '/pull/9007199254740992', root + '/pull/20/overview', root + '/pull/20/diff/extra']) {
    equal(parseWorkspacePath(pathname), undefined, pathname);
  }
});
