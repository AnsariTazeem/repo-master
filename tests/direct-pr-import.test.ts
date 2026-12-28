import { deepStrictEqual, match, ok, strictEqual } from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createApp } from '../src/server/app.ts';
import { createImportService } from '../src/server/jobs/import-service.ts';
import { createImporter } from '../src/server/jobs/importer.ts';
import { createGithubClient } from '../src/server/repositories/github.ts';
import { openStore } from '../src/server/store/store.ts';
import { createLandingRemote } from './support/landing-fixture.ts';
import { mockGithubFetch } from './support/mock-github.ts';

test('direct intake queues only the requested historical PR and preserves the normal history cursor', async (t) => {
  const remote = createLandingRemote();
  const root = mkdtempSync(join(tmpdir(), 'rm-target-'));
  const store = openStore(':memory:', []);
  const prefix = '/repos/acme/widgets';
  const routes = remote.routes('acme', 'widgets');
  Object.assign(routes, {
    [prefix]: { name: 'widgets', private: false, default_branch: 'main', owner: { login: 'acme' } },
    [`${prefix}/pulls?state=closed&base=main&sort=updated&direction=desc&per_page=10&page=1`]: [
      { number: 3, merged_at: '2026-02-03T00:00:00Z' },
    ],
    [prefix + '/pulls/77']: { merged_at: null },
    [prefix + '/pulls/8']: { ...routes[prefix + '/pulls/1'] as object, number: 8, base: { sha: remote.pulls.mergeCommit.baseSha, ref: 'release' } },
  });
  // Advertised parents disagree with native Git, including a nonexistent commit.
  // The actual importer must not update the row with its preliminary planned pins.
  const commitRoute = prefix + '/commits/' + remote.expected.mergeCommit.landed;
  routes[commitRoute] = { ...routes[commitRoute] as object, parents: [{ sha: 'f'.repeat(40) }, { sha: remote.pulls.mergeCommit.headSha }] };
  const { fetch, calls } = mockGithubFetch(routes);
  const github = createGithubClient({ fetch });
  const worker = createImporter({ store, github, gitRoot: root, remoteUrl: () => remote.path });
  const imports = createImportService({ store, github, importer: { kick() {} } });
  const app = createApp({ store, github, imports, visitors: store, gitRoot: root, limits: { importPerHour: 12 } });
  t.after(async () => { await app.close(); store.close(); remote.cleanup(); rmSync(root, { recursive: true, force: true }); });
  let cookie = '';
  async function post(number: unknown) {
    const response = await app.inject({ method: 'POST', url: '/api/repositories', headers: { cookie }, payload: { url: 'https://github.com/acme/widgets', pullNumber: number } });
    if (typeof response.headers['set-cookie'] === 'string') cookie = response.headers['set-cookie'].split(';')[0];
    return response;
  }
  const bad = await post(77);
  strictEqual(bad.statusCode, 422); match(bad.body, /has not been merged/);
  strictEqual((await post(999)).statusCode, 404);
  strictEqual((await post('1')).statusCode, 400);
  strictEqual((await post(8)).statusCode, 422);
  strictEqual(store.repositories().length, 0);

  strictEqual((await post(1)).statusCode, 202);
  strictEqual((await post(2)).statusCode, 202);
  const exact = (number: number, mine = true) => app.inject({ method: 'GET', url: `/api/repositories/acme/widgets/merges/${number}`, headers: mine ? { cookie } : {} });
  strictEqual((await exact(1)).json().merge.status, 'queued');
  strictEqual((await exact(1, false)).statusCode, 404);
  strictEqual((await exact(500)).statusCode, 404);
  const count = calls.length;
  strictEqual((await post(1)).statusCode, 202);
  strictEqual(calls.length, count);
  // Simulate a worker restart; no in-memory variable carries the chosen target.
  ok(await worker.runOnce());
  const ready = (await exact(1)).json().merge;
  strictEqual(ready.status, 'ready');
  strictEqual(ready.before, remote.expected.mergeCommit.before);
  strictEqual(ready.landed, remote.expected.mergeCommit.landed);
  strictEqual(calls.filter(call => call.url.includes('state=closed')).length, 0);
  strictEqual(store.importCursor(1, 'main'), undefined);
  ok(await worker.runOnce()); // regular history job while PR #2 is still waiting
  strictEqual(store.repositories()[0].status, 'ready');
  strictEqual((await exact(2)).json().merge.status, 'queued');
  const lease = store.claimJob(Date.now(), 10_000)!;
  strictEqual(lease.targetNumber, 2);
  ok(store.releaseJob(lease, Date.now()));
  strictEqual(store.repositories()[0].status, 'ready');
  await worker.drain();
  const submitted = (await exact(2)).json().merge;
  strictEqual(submitted.status, 'partial');
  strictEqual(submitted.basis, 'submitted-patch');
  strictEqual(submitted.before, remote.pulls.squash.baseSha);
  strictEqual(submitted.landed, remote.pulls.squash.headSha);
  deepStrictEqual(store.importCursor(1, 'main')?.oldest, { number: 3, mergedAt: '2026-02-03T00:00:00Z' });
  strictEqual(calls.filter(call => call.url.includes('state=closed')).length, 1);
  strictEqual((await exact(3)).json().merge.status, 'ready');
  const beforeReopen = calls.length;
  for (let i = 0; i < 14; i++) strictEqual((await post(1)).statusCode, 202);
  strictEqual(calls.length, beforeReopen);
  // A normal paged import may hit its time budget and leave a queued row without a live worker.
  store.saveMerge(1, { number: 6, url: 'https://github.com/acme/widgets/pull/6', mergedAt: '2026-02-06T00:00:00Z', before: '', landed: '', status: 'queued' });
  strictEqual((await post(6)).statusCode, 202);
  ok(store.hasRequestedImport?.('acme', 'widgets', 6));
  ok(await worker.runOnce());
  strictEqual((await exact(6)).json().merge.status, 'ready');
});

test('a stalled target exhausts its own lease and never strands or downgrades the healthy repository', (t) => {
  const store = openStore(':memory:', []);
  t.after(() => store.close());
  const repo = { owner: 'acme', name: 'widgets', defaultBranch: 'main' };
  const target = { number: 91, url: 'https://github.com/acme/widgets/pull/91', before: '', landed: '', mergedAt: '2026-01-01T00:00:00Z', status: 'queued' as const };
  const { repositoryId } = store.enqueueImport({ ...repo, target, maxAttempts: 1 }, 10);
  store.setRepositoryStatus(repositoryId, 'ready');
  const claimed = store.claimJob(10, 20)!;
  strictEqual(claimed.targetNumber, 91);
  strictEqual(store.claimJob(31, 20), undefined);
  strictEqual(store.repositories()[0].status, 'ready');
  const merge = store.repositories()[0].merges[0];
  strictEqual(merge.status, 'failed');
  match(merge.reason ?? '', /stopped responding/);
  strictEqual(store.hasRequestedImport?.('acme', 'widgets', 91), false);
});

test('retrying the last failed listed PR reconciles coverage without clearing an unrelated import error', async (t) => {
  const remote = createLandingRemote();
  const root = mkdtempSync(join(tmpdir(), 'rm-listed-retry-'));
  const store = openStore(':memory:', []);
  t.after(() => { store.close(); remote.cleanup(); rmSync(root, { recursive: true, force: true }); });
  const routes = {
    ...remote.routes('acme', 'widgets'),
    '/repos/acme/widgets': { name: 'widgets', private: false, default_branch: 'main', owner: { login: 'acme' } },
  };
  const github = createGithubClient({ fetch: mockGithubFetch(routes).fetch });
  const worker = createImporter({ store, github, gitRoot: root, remoteUrl: () => remote.path });
  const repo = { owner: 'acme', name: 'widgets', defaultBranch: 'main' };
  const listed = (number: number) => ({ number, url: `https://github.com/acme/widgets/pull/${number}`,
    before: '', landed: '', mergedAt: '2026-02-01T00:00:00Z', status: 'failed' as const });
  const seed = store.enqueueImport(repo, 0);
  const seedJob = store.claimJob(0, 1000)!;
  store.completeJob(seedJob);
  const id = seed.repositoryId;
  store.saveMerge(id, listed(1));
  store.saveMerge(id, { ...listed(7), status: 'partial', basis: 'submitted-patch' });
  store.setRepositoryStatus(id, 'partial', '1 of 2 merged PRs could not be imported.');
  store.enqueueImport({ ...repo, target: { ...listed(1), status: 'queued' } }, Date.now());
  ok(await worker.runOnce());
  const updated = store.repositories()[0];
  strictEqual(updated.merges.find(m => m.number === 1)?.status, 'ready');
  strictEqual(updated.status, 'partial');
  strictEqual(updated.failureReason, '1 merged PR uses the submitted patch because its landed range could not be proven.');
  store.saveMerge(id, listed(2));
  store.setRepositoryStatus(id, 'partial', 'The history listing stopped unexpectedly.');
  store.enqueueImport({ ...repo, target: { ...listed(2), status: 'queued' } }, Date.now());
  ok(await worker.runOnce());
  strictEqual(store.repositories()[0].failureReason, 'The history listing stopped unexpectedly.');
});
