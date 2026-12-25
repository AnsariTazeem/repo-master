import { deepStrictEqual, strictEqual } from 'node:assert/strict';
import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { createImporter } from '../src/server/jobs/importer.ts';
import { createGithubClient } from '../src/server/repositories/github.ts';
import { openStore } from '../src/server/store/store.ts';
import { createManyPullsRemote } from './support/many-pulls-remote.ts';
import { mockGithubFetch } from './support/mock-github.ts';

const path = '/repos/acme/widgets';
const identity = { name: 'widgets', private: false, default_branch: 'main', owner: { login: 'Acme' } };
const request = { owner: 'acme', name: 'widgets', defaultBranch: 'main', branch: 'release/v2' };
const target = { number: 7, url: 'https://github.com/acme/widgets/pull/7', before: '', landed: '', status: 'queued' as const };

function harness(t: TestContext, metadata: unknown, remote?: string) {
  const root = mkdtempSync(join(tmpdir(), 'repo-master-worker-access-'));
  const store = openStore(':memory:', []);
  t.after(() => { store.close(); rmSync(root, { recursive: true, force: true }); });
  const routes: Record<string, unknown> = { [path]: metadata };
  const { fetch, calls } = mockGithubFetch(routes);
  let clock = 0;
  let remoteReads = 0;
  const importer = createImporter({
    store, github: createGithubClient({ fetch, token: '' }), gitRoot: root, now: () => clock, retryDelayMs: 500,
    remoteUrl: () => { remoteReads++; return remote ?? join(root, 'not-a-remote'); },
  });
  return {
    store, importer, routes, calls, setClock: (ms: number) => { clock = ms; },
    assertNoSourceReads(attempts = 1) {
      strictEqual(remoteReads, 0);
      deepStrictEqual(readdirSync(root), []);
      deepStrictEqual(calls.map(call => call.url), Array.from({ length: attempts }, () => path));
    },
  };
}

test('rejects a queued history or direct PR import before touching Git when its repository stops being public', async (t) => {
  for (const [description, metadata] of Object.entries({
    private: { ...identity, private: true },
    deleted: { status: 404 },
    transferred: { ...identity, owner: { login: 'another-owner' } },
    renamed: { ...identity, name: 'another-name' },
  })) {
    for (const selected of [undefined, target]) {
      await t.test(`${description}, ${selected ? 'direct PR' : 'history'}`, async t => {
        const fixture = harness(t, metadata);
        const { jobId } = fixture.store.enqueueImport({ ...request, target: selected }, 0);
        strictEqual(await fixture.importer.runOnce(), true);
        strictEqual(fixture.store.jobState(jobId)?.status, 'failed');
        strictEqual(await fixture.importer.runOnce(), false);
        fixture.assertNoSourceReads();
      });
    }
  }
});

test('defers a queued import on unknown visibility and verifies again at the normal retry time', async (t) => {
  for (const [label, metadata, wait] of [
    ['incomplete metadata', { name: 'widgets', default_branch: 'main', owner: { login: 'acme' } }, 500],
    ['provider unavailable', { status: 503 }, 500],
    ['quota exhausted', { status: 429, headers: { 'x-ratelimit-reset': '10' } }, 10_000],
  ] as const) {
    await t.test(label, async t => {
      const fixture = harness(t, metadata);
      const { jobId } = fixture.store.enqueueImport(request, 0);
      strictEqual(await fixture.importer.runOnce(), true);
      strictEqual(fixture.store.jobState(jobId)?.status, 'queued');
      fixture.setClock(wait - 1);
      strictEqual(await fixture.importer.runOnce(), false);
      fixture.assertNoSourceReads();
      fixture.routes[path] = { ...identity, private: true };
      fixture.setClock(wait);
      strictEqual(await fixture.importer.runOnce(), true);
      strictEqual(fixture.store.jobState(jobId)?.status, 'failed');
      fixture.assertNoSourceReads(2);
    });
  }
});

test('one public identity read preserves an explicit branch or resolves a legacy job without a branch', async t => {
  const remote = createManyPullsRemote(0);
  t.after(remote.cleanup);
  remote.git('branch', request.branch);
  for (const explicit of [true, false]) {
    await t.test(explicit ? 'explicit branch' : 'unknown default', async t => {
      const fixture = harness(t, identity, remote.path);
      const expectedBranch = explicit ? request.branch : identity.default_branch;
      const listing = path + '/pulls?state=closed&base=' + encodeURIComponent(expectedBranch) + '&sort=updated&direction=desc&per_page=10&page=1';
      fixture.routes[listing] = [];
      const { jobId, repositoryId } = fixture.store.enqueueImport(explicit ? request : { ...request, branch: undefined, defaultBranch: '' }, 0);
      strictEqual(await fixture.importer.runOnce(), true);
      strictEqual(fixture.store.jobState(jobId)?.status, 'done');
      strictEqual(fixture.store.hasHead(repositoryId), true);
      strictEqual(fixture.store.importCursor(repositoryId, expectedBranch)?.exhausted, true);
      deepStrictEqual(fixture.calls.map(call => call.url), [path, listing]);
    });
  }
});
