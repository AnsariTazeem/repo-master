import { deepStrictEqual, doesNotMatch, equal, match, ok } from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { createApp } from '../src/server/app.ts';
import { createImportService } from '../src/server/jobs/import-service.ts';
import { createImporter } from '../src/server/jobs/importer.ts';
import { createGithubClient, createPublicGithubClient } from '../src/server/repositories/github.ts';
import { openStore } from '../src/server/store/store.ts';
import { createManyPullsRemote } from './support/many-pulls-remote.ts';
import { mockGithubFetch } from './support/mock-github.ts';

const upstream = '/repos/acme/widgets';
const listing = upstream + '/pulls?state=closed&base=main&sort=updated&direction=desc&per_page=10&page=1';
const collection = '/api/repositories';
const workspace = collection + '/acme/widgets';
const known = { owner: { login: 'acme' }, name: 'widgets', full_name: 'acme/widgets', default_branch: 'main', visibility: 'public', private: false };
type Transition = 'none' | 'transfer-after-fetch' | 'transfer-after-listing' | 'unknown-after-listing';

async function fixture(t: TestContext, transition: Transition = 'none', legacy = false) {
  const remote = createManyPullsRemote(1);
  const root = mkdtempSync(join(tmpdir(), 'repo-verified-workflow-'));
  const { sha, parent } = remote.commits.get(1)!;
  const date = remote.pulls[0].mergedAt;
  const store = openStore(':memory:', legacy ? [{ owner: 'acme', name: 'widgets', defaultBranch: 'main', headRevision: sha,
    merges: [{ number: 1, url: 'https://github.com/acme/widgets/pull/1', before: parent, landed: sha, status: 'ready' }] }] : []);
  const routes: Record<string,unknown> = {
    [upstream]: { ...known, id: 701 },
    [listing]: [{ number: 1, title: 'Document the first workflow', merged_at: date, merge_commit_sha: sha }],
    [upstream + '/pulls/1']: { html_url: 'https://github.com/acme/widgets/pull/1', merged_at: date, commits: 1,
      merge_commit_sha: sha, base: { sha: parent, ref: 'main' }, head: { sha } },
    [upstream + '/commits/' + sha]: { sha, parents: [{ sha: parent }], commit: { message: 'Change 1 (#1)' } },
    [upstream + '/pulls/1/commits?per_page=100']: [{ sha, parents: [{ sha: parent }], commit: { message: 'Change 1 (#1)' } }],
  };
  const anonymous = mockGithubFetch(routes);
  const standard = mockGithubFetch({ [upstream]: known });
  const github = createGithubClient({ token: '', fetch: standard.fetch });
  const publicGithub = createPublicGithubClient({ fetch: async (url, init) => {
    const result = await anonymous.fetch(url, init);
    if (new URL(String(url)).pathname === upstream + '/pulls') {
      if (transition === 'transfer-after-listing') routes[upstream] = { ...known, id: 702 };
      if (transition === 'unknown-after-listing') routes[upstream] = known;
    }
    return result;
  } });
  const imports = createImportService({ store, github, publicGithub, importer: { kick() {} } });
  const worker = createImporter({ store, github, publicGithub, gitRoot: root, remoteUrl: () => {
    // The transfer takes place after worker admission; its next proof is taken after Git returns.
    if (transition === 'transfer-after-fetch') routes[upstream] = { ...known, id: 702 };
    return remote.path;
  } });
  const app = createApp({ store, github, gitRoot: root, imports, visitors: store, limits: { importPerHour: 30 } });
  t.after(async () => { await app.close(); store.close(); remote.cleanup(); rmSync(root, { recursive: true, force: true }); });
  const base = await app.listen({ host: '127.0.0.1', port: 0 });
  const visitor = async () => {
    const response = await fetch(base + collection);
    const cookie = response.headers.get('set-cookie')!.split(';')[0];
    await response.arrayBuffer();
    return {
      open: () => fetch(base + collection, { method: 'POST', headers: { cookie, 'content-type':'application/json' },
        body: JSON.stringify({ url: 'https://github.com/acme/widgets' }) }),
      get: (path: string) => fetch(base + path, { headers: { cookie } }),
    };
  };
  const [owner, other] = await Promise.all([visitor(), visitor()]);
  return { store, sha, parent, owner, other, worker, anonymous, standard, routes };
}

test('a newly verified import opens through the normal collection, PR history and revision-pinned source', async t => {
  const { sha, parent, owner, other, worker, anonymous, standard } = await fixture(t);
  equal((await owner.open()).status, 202);
  equal(await worker.runOnce(), true);
  const repoList = await (await owner.get(collection)).json();
  equal(repoList.repositories.length, 1);
  equal(repoList.repositories[0].status, 'ready');
  equal(repoList.repositories[0].headRevision, sha);
  doesNotMatch(JSON.stringify(repoList), /artifactKey|upstreamId/);
  const history = await (await owner.get(workspace + '/merges?limit=10')).json();
  equal(history.merges.length, 1);
  const pr = history.merges[0];
  equal(pr.title, 'Document the first workflow');
  equal(pr.status, 'ready'); equal(pr.before, parent); equal(pr.landed, sha);
  const map = await owner.get(workspace + '/map?revision=' + sha + '&merge=1');
  equal(map.status, 200);
  const mapData = await map.json();
  equal(mapData.revision, sha); equal(mapData.totalFiles, 2);
  const diff = await owner.get(workspace + '/merges/1/files?path=file-1.txt');
  equal(diff.status, 200);
  const patch = await diff.json();
  equal(patch.state, 'available'); deepStrictEqual(patch.comparison, { before: parent, landed: sha });
  equal(patch.hunks[0].lines[0].kind, 'add'); equal(patch.hunks[0].lines[0].text, 'change 1');
  const source = await owner.get(workspace + '/source?revision=' + sha + '&path=file-1.txt&start=1&end=1');
  equal(source.status, 200); equal((await source.json()).lines[0].text, 'change 1');
  deepStrictEqual((await (await other.get(collection)).json()).repositories, []);
  equal((await other.get(workspace + '/merges')).status, 404);
  equal(standard.calls.length, 0);
  ok(anonymous.calls.some(item => item.url === listing));
  ok(anonymous.calls.every(item => !new Headers(item.headers).has('authorization')));
});

for (const boundary of ['transfer-after-fetch', 'transfer-after-listing'] as const) {
  test('a changed public identity cannot publish a different repository: ' + boundary, async t => {
    const { owner, other, worker, anonymous, standard, sha } = await fixture(t, boundary);
    equal((await owner.open()).status, 202);
    equal(await worker.runOnce(), true);
    equal(anonymous.calls.some(item => item.url === listing), boundary === 'transfer-after-listing');
    for (const visitor of [owner, other]) {
      deepStrictEqual((await (await visitor.get(collection)).json()).repositories, []);
      equal((await visitor.get(workspace + '/merges')).status, 404);
      equal((await visitor.get(workspace + '/source?revision=' + sha + '&path=file-1.txt')).status, 404);
    }
    equal((await owner.open()).status, 404);
    equal(standard.calls.length, 0);
  });
}

test('incomplete public identity after a PR listing cannot publish those PRs or complete the import', async t => {
  const { owner, worker, anonymous, routes, standard } = await fixture(t, 'unknown-after-listing');
  equal((await owner.open()).status, 202); equal(await worker.runOnce(), true);
  ok(anonymous.calls.some(item => item.url === listing), 'the candidate listing really arrived');
  const pending = await (await owner.get(workspace + '/merges')).json();
  deepStrictEqual(pending.merges, []); ok(!['partial', 'ready'].includes(pending.status));
  equal(anonymous.calls.filter(item => item.url === upstream + '/pulls/1').length, 0);
  equal(standard.calls.length, 0);
  // Invalid metadata is retryable, not an authoritative ownership change.
  routes[upstream] = { ...known, id: 701 };
  equal((await owner.open()).status, 202);
});

test('an existing repository without a known upstream ID is not retroactively rebound on reopen', async t => {
  const { owner, sha, anonymous, standard, store } = await fixture(t, 'none', true);
  equal((await owner.open()).status, 202);
  const history = await owner.get(workspace + '/merges');
  equal(history.status, 200);
  equal((await history.json()).merges[0].landed, sha);
  equal(store.importIdentity('acme', 'widgets'), undefined);
  match(standard.calls[0].url, /\/acme\/widgets$/); equal(anonymous.calls.length, 0);
});
