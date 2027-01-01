import { deepStrictEqual, strictEqual } from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createApp } from '../src/server/app.ts';
import { createGithubClient } from '../src/server/repositories/github.ts';
import { createImporter } from '../src/server/jobs/importer.ts';
import { createImportService } from '../src/server/jobs/import-service.ts';
import { openStore } from '../src/server/store/store.ts';
import { createLandingRemote } from './support/landing-fixture.ts';
import { mockGithubFetch } from './support/mock-github.ts';

const url = 'https://github.com/acme/widgets';

function setup(context: { after(fn: () => void): void }, overrides: Record<string, unknown> = {}) {
  const remote = createLandingRemote();
  const work = mkdtempSync(join(tmpdir(), 'repo-master-import-'));
  const routes: Record<string, unknown> = {
    '/repos/acme/widgets': { name: 'widgets', private: false, default_branch: 'main', owner: { login: 'acme' } },
    '/repos/acme/widgets/branches/release': {},
    '/repos/acme/widgets/pulls?state=closed&base=main&sort=updated&direction=desc&per_page=10&page=1': Object.values(remote.pulls).map(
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
  const { app, importer, post, calls, remote } = setup(context);
  const response = await post({ url });
  strictEqual(response.statusCode, 202);
  deepStrictEqual(response.json(), {
    repository: { id: 'acme/widgets', owner: 'acme', name: 'widgets', defaultBranch: 'main', branch: 'main', status: 'queued', queuePosition: 1 },
  });
  strictEqual(calls.some((call) => call.url.includes('/pulls?')), false);

  await importer.idle();
  const summary = (await app.inject('/api/repositories')).json().repositories[0];
  strictEqual(summary.branch, 'main');
  strictEqual(summary.defaultBranch, 'main');
  const body = await merges(app);
  strictEqual(body.status, 'partial');
  deepStrictEqual(body.merges.map((merge: { number: number }) => merge.number), [1, 2, 3, 4, 5, 6]);
  deepStrictEqual(
    body.merges.map((merge: { basis: string; status: string }) => [merge.basis, merge.status]),
    [
      ['merge-commit', 'ready'],
      ['submitted-patch', 'partial'],
      [undefined, 'ready'],
      ['submitted-patch', 'partial'],
      ['submitted-patch', 'partial'],
      [undefined, 'ready'],
    ],
  );
  // Production clients display every 'partial' row as a submitted patch.
  // API inventory and exact revisions must honor that contract, even where the native
  // first parent is known but cannot stand for the entire multi-commit PR.
  for (const row of body.merges) if (row.status === 'partial') {
    strictEqual(row.basis, 'submitted-patch');
    const pull = Object.values(remote.pulls).find(p => p.number === row.number)!;
    strictEqual(row.before, remote.git('merge-base', '--all', pull.baseSha, pull.headSha));
    strictEqual(row.landed, pull.headSha);
  }
  for (const n of [2, 6] as const) {
    const route = '/api/repositories/acme/widgets/merges/' + n;
    const row = (await app.inject(route)).json().merge;
    if (n === 2) {
      strictEqual(row.before, remote.pulls.squash.baseSha);
      strictEqual(row.landed, remote.pulls.squash.headSha);
      strictEqual(row.basis, 'submitted-patch');
      strictEqual(row.label, 'Submitted patch: the landed range could not be proven');
    } else {
      const native = remote.expected.squash.landed;
      const first = remote.git('cat-file', 'commit', native).split('\n').find(line => line.startsWith('parent '))!.slice(7);
      strictEqual(row.before, first);
      strictEqual(row.landed, native);
      strictEqual(row.basis, undefined);
      strictEqual(row.label, 'Landed first-parent comparison; merge method unverified');
    }
    const inventory = (await app.inject(route + '/inventory')).json();
    strictEqual(inventory.state, 'available');
    deepStrictEqual(inventory.files.map((f: { path: string }) => f.path), ['squash.txt']);
  }
  strictEqual(body.merges[3].label, 'Submitted patch: the landed range could not be proven');

  const verified = (await app.inject('/api/repositories/acme/widgets/merges/3')).json().merge;
  strictEqual(verified.before, remote.expected.rebase.before);
  strictEqual(verified.landed, remote.expected.rebase.landed);
  strictEqual(verified.label, 'Landed range matches the submitted commits in order; merge method unverified');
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
  const listing = '/repos/acme/widgets/pulls?state=closed&base=main&sort=updated&direction=desc&per_page=10&page=1';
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
  const listing = '/repos/acme/widgets/pulls?state=closed&base=main&sort=updated&direction=desc&per_page=10&page=1';
  const { app, importer, post, calls } = setup(context, { [listing]: { status: 404 } });
  await post({ url });
  await importer.idle();
  strictEqual(calls.filter((call) => call.url === listing).length, 1);
  strictEqual((await app.inject('/api/repositories')).json().repositories[0].failureReason, 'Not found on GitHub. The repository must be public.');
});

test('tracks a requested branch', async (context) => {
  const { app, importer, post } = setup(context, {
    '/repos/acme/widgets/pulls?state=closed&base=release&sort=updated&direction=desc&per_page=10&page=1': [],
  });
  const response = await post({ url, branch: 'release' });
  strictEqual(response.json().repository.branch, 'release');
  await importer.idle();
  const summary = (await app.inject('/api/repositories')).json().repositories[0];
  strictEqual(summary.branch, 'release');
  strictEqual(summary.defaultBranch, 'main');
  const body = await merges(app);
  strictEqual(body.status, 'ready');
  deepStrictEqual(body.merges, []);
});
