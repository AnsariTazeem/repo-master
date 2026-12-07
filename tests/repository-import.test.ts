import { deepStrictEqual, strictEqual } from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createApp } from '../src/server/app.ts';
import { createGithubClient } from '../src/server/imports/github.ts';
import { createImporter } from '../src/server/imports/importer.ts';
import { createImportService } from '../src/server/imports/service.ts';
import { openStore } from '../src/server/store/store.ts';
import { createLandingRemote } from './support/landing-fixture.ts';
import { mockGithubFetch } from './support/mock-github.ts';

const url = 'https://github.com/acme/widgets';

function setup(context: { after(fn: () => void): void }, overrides: Record<string, unknown> = {}) {
  const remote = createLandingRemote();
  const work = mkdtempSync(join(tmpdir(), 'repo-master-import-'));
  const routes: Record<string, unknown> = {
    '/repos/acme/widgets': { name: 'widgets', default_branch: 'main', owner: { login: 'acme' } },
    '/repos/acme/widgets/branches/release': {},
    '/repos/acme/widgets/pulls?state=closed&base=main&sort=updated&direction=desc&per_page=100&page=1': Object.values(remote.pulls).map(
      (pull) => ({ number: pull.number, merged_at: `2026-02-0${pull.number}T00:00:00Z` }),
    ),
    ...remote.routes('acme', 'widgets'),
    ...overrides,
  };
  const { fetch, calls } = mockGithubFetch(routes);
  const store = openStore(':memory:', []);
  const github = createGithubClient({ fetch });
  let remoteUrl = remote.path;
  const importer = createImporter({ store, github, gitRoot: work, remoteUrl: () => remoteUrl, retryDelayMs: 0 });
  const app = createApp({ store, gitRoot: work, imports: createImportService({ store, github, importer }) });
  context.after(async () => {
    await importer.idle();
    await app.close();
    store.close();
    remote.cleanup();
    rmSync(work, { recursive: true, force: true });
  });
  const post = (body: unknown) => app.inject({ method: 'POST', url: '/api/repositories', payload: body as object });
  return { app, store, importer, remote, calls, post, setRemote: (value: string) => (remoteUrl = value) };
}

const merges = async (app: ReturnType<typeof setup>['app']) =>
  (await app.inject('/api/repositories/acme/widgets/merges')).json();

test('rejects invalid submissions and reports when importing is disabled', async (context) => {
  const { post } = setup(context);
  for (const body of [{}, { url: 'http://github.com/acme/widgets' }, { url: `${url}/pull/1` }, { url, branch: '../x' }, null]) {
    const response = await post(body);
    strictEqual(response.statusCode, 400, JSON.stringify(body));
    strictEqual(typeof response.json().error, 'string');
  }
  strictEqual((await post({ url: 'https://github.com/acme/unknown' })).statusCode, 404);
  strictEqual((await post({ url, branch: 'missing' })).statusCode, 404);

  const disabled = createApp({});
  context.after(() => disabled.close());
  strictEqual((await disabled.inject({ method: 'POST', url: '/api/repositories', payload: { url } })).statusCode, 501);
});

test('returns a queued repository promptly, then publishes every landed merge', async (context) => {
  const { app, importer, post, calls } = setup(context);
  const response = await post({ url });
  strictEqual(response.statusCode, 202);
  deepStrictEqual(response.json(), {
    repository: { id: 'acme/widgets', owner: 'acme', name: 'widgets', defaultBranch: 'main', branch: 'main', status: 'queued' },
  });
  strictEqual(calls.some((call) => call.url.includes('/pulls?')), false);

  await importer.idle();
  const body = await merges(app);
  strictEqual(body.status, 'partial');
  deepStrictEqual(body.merges.map((merge: { number: number }) => merge.number), [1, 2, 3, 4, 5, 6]);
  deepStrictEqual(
    body.merges.map((merge: { basis: string; status: string }) => [merge.basis, merge.status]),
    [
      ['merge-commit', 'ready'],
      ['squash', 'ready'],
      ['rebase', 'ready'],
      ['submitted-patch', 'partial'],
      ['submitted-patch', 'partial'],
      ['squash', 'ready'],
    ],
  );
  strictEqual(body.merges[3].label, 'Submitted patch: the landed range could not be proven');

  const inventory = (await app.inject('/api/repositories/acme/widgets/merges/3/inventory')).json();
  strictEqual(inventory.state, 'available');
  deepStrictEqual(inventory.files, [
    { status: 'A', path: 'r1.txt' },
    { status: 'A', path: 'r2.txt' },
  ]);
  const listed = (await app.inject('/api/repositories')).json().repositories[0];
  strictEqual(listed.status, 'partial');
});

test('does not duplicate merges on repeated imports or refreshes', async (context) => {
  const { app, store, importer, post, calls } = setup(context);
  await Promise.all([post({ url }), post({ url }), post({ url: `${url}` })]);
  await importer.idle();
  const first = await merges(app);
  strictEqual(first.merges.length, 6);

  const detailCalls = () => calls.filter((call) => /\/pulls\/\d+$/.test(call.url)).length;
  const before = detailCalls();
  await post({ url });
  await importer.idle();
  deepStrictEqual(await merges(app), first);
  strictEqual(detailCalls(), before);
  strictEqual(store.repositories().length, 1);
});

test('limits the import to the requested number of recent merges', async (context) => {
  const { app, store, importer } = setup(context);
  store.enqueueImport({ owner: 'acme', name: 'widgets', defaultBranch: 'main', limit: 2 }, Date.now());
  await importer.drain();
  deepStrictEqual((await merges(app)).merges.map((merge: { number: number }) => merge.number), [5, 6]);
});

test('shows why an import failed and recovers on retry', async (context) => {
  const { app, importer, post, setRemote, remote } = setup(context);
  setRemote('/nonexistent/remote');
  await post({ url });
  await importer.idle();
  const failed = (await app.inject('/api/repositories')).json().repositories[0];
  strictEqual(failed.status, 'failed');
  strictEqual(failed.failureReason, '6 of 6 merged PRs could not be imported.');
  const body = await merges(app);
  strictEqual(body.merges[0].status, 'failed');
  strictEqual(body.merges[0].reason, 'The commits for PR #1 could not be fetched.');
  const inventory = (await app.inject('/api/repositories/acme/widgets/merges/1/inventory')).json();
  strictEqual(inventory.state, 'unavailable');
  strictEqual(inventory.reason, 'The commits for PR #1 could not be fetched.');

  setRemote(remote.path);
  await post({ url });
  await importer.idle();
  const recovered = await merges(app);
  strictEqual(recovered.status, 'partial');
  strictEqual(recovered.merges.filter((merge: { status: string }) => merge.status === 'failed').length, 0);
});

test('fails with the provider reason after bounded retries', async (context) => {
  const listing = '/repos/acme/widgets/pulls?state=closed&base=main&sort=updated&direction=desc&per_page=100&page=1';
  const { app, store, importer, post, calls } = setup(context, { [listing]: { status: 502 } });
  await post({ url });
  await importer.idle();
  const repository = (await app.inject('/api/repositories')).json().repositories[0];
  strictEqual(repository.status, 'failed');
  strictEqual(repository.failureReason, 'GitHub request failed (502).');
  strictEqual(calls.filter((call) => call.url === listing).length, 3);
  strictEqual(store.jobState(1)?.status, 'failed');
  strictEqual(store.jobState(1)?.attempts, 3);
});

test('stops retrying at once when the repository is not found', async (context) => {
  const listing = '/repos/acme/widgets/pulls?state=closed&base=main&sort=updated&direction=desc&per_page=100&page=1';
  const { app, importer, post, calls } = setup(context, { [listing]: { status: 404 } });
  await post({ url });
  await importer.idle();
  strictEqual(calls.filter((call) => call.url === listing).length, 1);
  strictEqual((await app.inject('/api/repositories')).json().repositories[0].failureReason, 'Not found on GitHub. The repository must be public.');
});

test('tracks a requested branch', async (context) => {
  const { app, importer, post } = setup(context, {
    '/repos/acme/widgets/pulls?state=closed&base=release&sort=updated&direction=desc&per_page=100&page=1': [],
  });
  const response = await post({ url, branch: 'release' });
  strictEqual(response.json().repository.branch, 'release');
  await importer.idle();
  const body = await merges(app);
  strictEqual(body.status, 'ready');
  deepStrictEqual(body.merges, []);
});

test('rate-limited per-merge calls leave remaining merges queued and retry at the reset time', async (context) => {
  const work = mkdtempSync(join(tmpdir(), 'repo-master-ratelimit-'));
  context.after(() => rmSync(work, { recursive: true, force: true }));
  const resetEpochSec = Math.floor(Date.now() / 1000) + 60;
  let perPrCallCount = 0;

  const fetchMock = (async (input: string | URL | Request) => {
    const path = new URL(String(input)).pathname + new URL(String(input)).search;
    if (path === '/repos/acme/widgets') return new Response(JSON.stringify({ name: 'widgets', default_branch: 'main', owner: { login: 'acme' } }), { status: 200 });
    if (path.includes('/pulls?')) return new Response(JSON.stringify([
      { number: 1, merged_at: '2026-01-03T00:00:00Z' },
      { number: 2, merged_at: '2026-01-02T00:00:00Z' },
      { number: 3, merged_at: '2026-01-01T00:00:00Z' },
    ]), { status: 200 });
    if (/\/pulls\/\d+$/.test(path)) {
      perPrCallCount += 1;
      if (perPrCallCount <= 1) return new Response('{}', { status: 403, headers: { 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': String(resetEpochSec) } });
      return new Response('{}', { status: 503 });
    }
    return new Response('{}', { status: 404 });
  }) as typeof fetch;

  const store = openStore(':memory:', []);
  context.after(() => store.close());
  const github = createGithubClient({ fetch: fetchMock, token: undefined });
  const now = { value: 0 };
  const importer = createImporter({ store, github, gitRoot: work, remoteUrl: () => '/nonexistent/remote', retryDelayMs: 10, now: () => now.value });
  context.after(async () => importer.idle());

  store.enqueueImport({ owner: 'acme', name: 'widgets', defaultBranch: 'main' }, 0);

  // First run: rate limit hit on the first per-PR call → that merge and all remaining stay queued.
  await importer.runOnce();
  const after1 = store.mergeStatuses(1);
  for (const [num, status] of after1) {
    strictEqual(status, 'queued', `PR #${num} should be queued after rate limit, got ${status}`);
  }
  strictEqual(store.jobState(1)?.status, 'queued');

  // Job is not due yet (reset time is in the future relative to now=0).
  now.value = 0;
  strictEqual(await importer.runOnce(), false);

  // Advance time past the reset, run again: per-PR calls return 503 → retryable failures.
  now.value = resetEpochSec * 1000 + 1000;
  await importer.runOnce();
  const after2 = store.mergeStatuses(1);
  for (const [num, status] of after2) {
    strictEqual(status, 'failed', `PR #${num} should be failed after retry, got ${status}`);
  }
});
