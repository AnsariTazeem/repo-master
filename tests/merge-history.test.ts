import { deepStrictEqual, strictEqual } from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createApp } from '../src/server/app.ts';
import { createGithubClient, type GithubClient, type MergedPull } from '../src/server/repositories/github.ts';
import { createImporter } from '../src/server/jobs/importer.ts';
import { createImportService } from '../src/server/jobs/import-service.ts';
import { openStore } from '../src/server/store/store.ts';
import { createLandingRemote } from './support/landing-fixture.ts';
import { mockGithubFetch } from './support/mock-github.ts';

const url = 'https://github.com/acme/widgets';
const base = '/api/repositories/acme/widgets/merges';

/** A provider over six merged pulls; `available` limits which ones exist yet. */
function setup(context: { after(fn: () => void): void }) {
  const remote = createLandingRemote();
  const work = mkdtempSync(join(tmpdir(), 'repo-master-history-'));
  const { fetch } = mockGithubFetch({
    '/repos/acme/widgets': { name: 'widgets', private: false, default_branch: 'main', owner: { login: 'acme' } },
    ...remote.routes('acme', 'widgets'),
  });
  const real = createGithubClient({ fetch });
  const state = { available: 6, requests: [] as unknown[] };
  const all: MergedPull[] = Object.values(remote.pulls)
    .map((pull) => ({
      number: pull.number,
      mergedAt: `2026-02-0${pull.number}T00:00:00Z`,
      title: `Change ${pull.number} for the ${pull.number % 2 ? 'billing' : 'search'} page`,
      author: pull.number % 2 ? 'ada' : 'grace',
    }))
    .sort((a, b) => a.number - b.number);
  const github: GithubClient = {
    ...real,
    async mergedPulls(_owner, _name, _branch, limit, window) {
      state.requests.push({ limit, window });
      return all
        .slice(0, state.available)
        .filter((pull) => !window?.olderThan || pull.mergedAt < window.olderThan.mergedAt)
        .filter((pull) => !window?.since || pull.mergedAt >= window.since)
        .sort((a, b) => b.mergedAt.localeCompare(a.mergedAt))
        .slice(0, limit);
    },
  };
  const store = openStore(':memory:', []);
  const importer = createImporter({ store, github, gitRoot: work, remoteUrl: () => remote.path, retryDelayMs: 0 });
  const imports = createImportService({ store, github, importer });
  const app = createApp({ store, gitRoot: work, imports });
  context.after(async () => {
    await importer.idle();
    await app.close();
    store.close();
    remote.cleanup();
    rmSync(work, { recursive: true, force: true });
  });
  const list = async (query = '') => (await app.inject(`${base}${query}`)).json();
  const numbers = (body: { merges: { number: number }[] }) => body.merges.map((merge) => merge.number);
  return { app, store, importer, imports, state, list, numbers };
}

test('imports a bounded first page and loads older merges without duplicates', async (context) => {
  const { app, store, importer, imports, list, numbers } = setup(context);
  store.enqueueImport({ owner: 'acme', name: 'widgets', defaultBranch: 'main', limit: 2 }, Date.now());
  await importer.drain();
  deepStrictEqual(numbers(await list('?limit=100')), [6, 5]);
  strictEqual((await list('?limit=100')).olderAvailable, true);

  const older = { owner: 'acme', name: 'widgets', defaultBranch: 'main', limit: 2, mode: 'older' } as const;
  store.enqueueImport(older, Date.now());
  await importer.drain();
  deepStrictEqual(numbers(await list('?limit=100')), [6, 5, 4, 3]);
  strictEqual((await list('?limit=100')).olderAvailable, true);

  const response = await app.inject({ method: 'POST', url: `${base}/older` });
  strictEqual(response.statusCode, 202);
  await importer.idle();
  const final = await list('?limit=100');
  deepStrictEqual(numbers(final), [6, 5, 4, 3, 2, 1]);
  strictEqual(final.olderAvailable, false);

  // Nothing is queued once the history is exhausted.
  imports.loadOlder('acme', 'widgets');
  await importer.idle();
  deepStrictEqual(numbers(await list('?limit=100')), [6, 5, 4, 3, 2, 1]);
  strictEqual((await app.inject({ method: 'POST', url: '/api/repositories/acme/none/merges/older' })).statusCode, 404);
});

test('refresh imports only newer merges and never duplicates a merge', async (context) => {
  const { store, importer, state, list, numbers } = setup(context);
  state.available = 4;
  store.enqueueImport({ owner: 'acme', name: 'widgets', defaultBranch: 'main', limit: 3 }, Date.now());
  await importer.drain();
  deepStrictEqual(numbers(await list('?limit=100')), [4, 3, 2]);

  state.available = 6;
  store.enqueueImport({ owner: 'acme', name: 'widgets', defaultBranch: 'main' }, Date.now());
  await importer.drain();
  deepStrictEqual(numbers(await list('?limit=100')), [6, 5, 4, 3, 2]);
  strictEqual(new Set(store.repositories()[0].merges.map((merge) => merge.number)).size, 5);
  deepStrictEqual((state.requests.at(-1) as { window: unknown }).window, { since: '2026-02-04T00:00:00Z' });

  store.enqueueImport({ owner: 'acme', name: 'widgets', defaultBranch: 'main' }, Date.now());
  await importer.drain();
  deepStrictEqual(numbers(await list('?limit=100')), [6, 5, 4, 3, 2]);
});

test('pages through stored merges with a cursor and bounds the page size', async (context) => {
  const { importer, store, list, numbers, app } = setup(context);
  store.enqueueImport({ owner: 'acme', name: 'widgets', defaultBranch: 'main', limit: 6 }, Date.now());
  await importer.drain();

  const first = await list('?limit=4');
  deepStrictEqual(numbers(first), [6, 5, 4, 3]);
  strictEqual(typeof first.nextCursor, 'string');
  const second = await list(`?limit=4&cursor=${first.nextCursor}`);
  deepStrictEqual(numbers(second), [2, 1]);
  strictEqual(second.nextCursor, null);

  strictEqual((await list('?cursor=' + first.nextCursor)).merges.length, 2);
  strictEqual((await list('')).nextCursor, undefined);
  for (const query of ['?limit=0', '?limit=-1', '?limit=abc', '?limit=2.5', '?cursor=%25%25', '?q=a&q=b']) {
    strictEqual((await app.inject(`${base}${query}`)).statusCode, 400, query);
  }
  strictEqual((await list('?limit=100000')).merges.length, 6);
});

test('searches by number, title and author text', async (context) => {
  const { importer, store, list, numbers } = setup(context);
  store.enqueueImport({ owner: 'acme', name: 'widgets', defaultBranch: 'main', limit: 6 }, Date.now());
  await importer.drain();
  deepStrictEqual(numbers(await list('?q=4')), [4]);
  deepStrictEqual(numbers(await list('?q=%233')), [3]);
  deepStrictEqual(numbers(await list('?q=%2310')), []);
  deepStrictEqual(numbers(await list('?q=BILLING')), [5, 3, 1]);
  deepStrictEqual(numbers(await list('?q=grace&limit=2')), [6, 4]);
  strictEqual((await list('?q=grace&limit=2')).nextCursor !== null, true);
  deepStrictEqual(numbers(await list('?q=nothing')), []);
  const [newest] = (await list('?limit=1')).merges;
  strictEqual(newest.title, 'Change 6 for the search page');
  strictEqual(newest.author, 'grace');
  strictEqual(newest.mergedAt, '2026-02-06T00:00:00Z');
});

test('the GitHub listing reads title and author and honours the window', async () => {
  const listing = '/repos/acme/widgets/pulls?state=closed&base=main&sort=updated&direction=desc&per_page=10&page=1';
  const pull = (number: number, day: number) => ({
    number,
    title: `Change ${number}`,
    user: { login: 'ada' },
    merged_at: `2026-03-0${day}T00:00:00Z`,
    updated_at: `2026-03-0${day}T01:00:00Z`,
  });
  const { fetch } = mockGithubFetch({ [listing]: [pull(9, 5), pull(8, 4), pull(7, 3), pull(6, 2), { number: 5, merged_at: null }] });
  const github = createGithubClient({ fetch });
  const all = await github.mergedPulls('acme', 'widgets', 'main', 10);
  deepStrictEqual(all.map((item) => [item.number, item.title, item.author]), [[9, 'Change 9', 'ada'], [8, 'Change 8', 'ada'], [7, 'Change 7', 'ada'], [6, 'Change 6', 'ada']]);
  const older = await github.mergedPulls('acme', 'widgets', 'main', 2, { olderThan: { mergedAt: '2026-03-04T00:00:00Z', number: 8 } });
  deepStrictEqual(older.map((item) => item.number), [7, 6]);
  const newer = await github.mergedPulls('acme', 'widgets', 'main', 10, { since: '2026-03-04T00:00:00Z' });
  deepStrictEqual(newer.map((item) => item.number), [9, 8]);
});
