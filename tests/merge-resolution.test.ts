import { deepStrictEqual, strictEqual } from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { MergeRecord, RepositoryRecord } from '../src/server/repositories/catalog.ts';
import { createApp } from '../src/server/app.ts';
import { isUsable, localGitPath, resolveMerge } from '../src/server/merges/resolve.ts';

const merge = (number: number, extra: Partial<MergeRecord> = {}): MergeRecord => ({
  number,
  url: `https://github.com/acme/app/pull/${number}`,
  before: 'a'.repeat(40),
  landed: 'b'.repeat(40),
  ...extra,
});
const repository: RepositoryRecord = {
  owner: 'acme',
  name: 'app',
  defaultBranch: 'main',
  merges: [merge(1), merge(2, { status: 'partial' }), merge(3, { status: 'importing', reason: 'Still fetching.' }), merge(4, { status: 'failed' })],
};
const find = (owner: string, name: string) => (owner === 'acme' && name === 'app' ? repository : undefined);
const params = (number: string) => ({ owner: 'acme', name: 'app', number });

test('only merges without a status, ready or partial are usable', () => {
  const statuses = [undefined, 'ready', 'partial', 'queued', 'importing', 'failed'] as const;
  deepStrictEqual(statuses.map((status) => isUsable(merge(1, { status }))), [true, true, true, false, false, false]);
});

test('resolveMerge separates unknown, unavailable and ready merges', () => {
  strictEqual(resolveMerge(find, params('1')).state, 'ready');
  strictEqual(resolveMerge(find, params('2')).state, 'ready');
  for (const number of ['99', '0', '01', '1x', '-1', '']) strictEqual(resolveMerge(find, params(number)).state, 'not-found');
  strictEqual(resolveMerge(find, { owner: 'acme', name: 'other', number: '1' }).state, 'not-found');

  const unavailable = resolveMerge(find, params('3'));
  strictEqual(unavailable.state, 'unavailable');
  if (unavailable.state === 'unavailable') {
    deepStrictEqual(unavailable.body, {
      repository: 'acme/app',
      merge: 3,
      comparison: { before: 'a'.repeat(40), landed: 'b'.repeat(40) },
      state: 'unavailable',
      reason: 'Still fetching.',
    });
  }
  const failed = resolveMerge(find, params('4'));
  if (failed.state === 'unavailable') strictEqual(failed.body.reason, 'This merged PR has not finished importing.');
});

test('localGitPath returns the directory only when it exists', () => {
  const root = mkdtempSync(join(tmpdir(), 'repo-master-resolve-'));
  try {
    strictEqual(localGitPath(undefined, repository), undefined);
    strictEqual(localGitPath(root, repository), undefined);
    mkdirSync(join(root, 'acme', 'app.git'), { recursive: true });
    strictEqual(localGitPath(root, repository), join(root, 'acme', 'app.git'));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('inventory, overview and impact answer a merge that is still importing with the same body', async (context) => {
  const app = createApp({ catalog: [repository] });
  context.after(() => app.close());
  const get = async (route: string, number: number) => {
    const response = await app.inject({ method: 'GET', url: `/api/repositories/acme/app/merges/${number}/${route}` });
    return { status: response.statusCode, body: response.json() };
  };
  for (const route of ['inventory', 'overview', 'impact']) {
    const waiting = await get(route, 3);
    strictEqual(waiting.status, 200);
    deepStrictEqual(waiting.body, {
      repository: 'acme/app',
      merge: 3,
      comparison: { before: 'a'.repeat(40), landed: 'b'.repeat(40) },
      state: 'unavailable',
      reason: 'Still fetching.',
    });
    strictEqual((await get(route, 99)).status, 404);
  }
});

test('routes that read local Git data report a missing directory the same way', async (context) => {
  const root = mkdtempSync(join(tmpdir(), 'repo-master-resolve-'));
  context.after(() => rmSync(root, { recursive: true, force: true }));
  const app = createApp({ catalog: [repository], gitRoot: root });
  context.after(() => app.close());
  const base = '/api/repositories/acme/app';

  const files = await app.inject({ method: 'GET', url: `${base}/merges/1/files?path=a.ts` });
  strictEqual(files.json().state, 'unavailable');
  strictEqual(files.json().reason, 'No local Git data is available for acme/app.');
  const source = await app.inject({ method: 'GET', url: `${base}/source?revision=${'b'.repeat(40)}&path=a.ts&start=1&end=2` });
  strictEqual(source.statusCode, 503);
  const retrieve = await app.inject({ method: 'POST', url: '/api/retrieve', payload: { repository: 'acme/app', revision: 'b'.repeat(40), question: 'a.ts' } });
  strictEqual(retrieve.json().state, 'unavailable');
});
