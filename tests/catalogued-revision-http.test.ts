import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import { test } from 'node:test';
import { createApp } from '../src/server/app.ts';
import { registerLocalGitCheckout } from '../src/server/git/public-fetch-policy.ts';
import { createRepositoryProofChecker } from '../src/server/jobs/repository-visibility.ts';
import { localRepositoryPath } from '../src/server/merges/index.ts';
import { forgetWorkspaces } from '../src/server/packages/index.ts';
import { createPublicGithubClient } from '../src/server/repositories/github.ts';
import { openStore } from '../src/server/store/store.ts';
import { newVisitorId, visitorCookieName } from '../src/server/visitors/index.ts';
import { createSourceRepository, gitIn } from './support/blobless-repo.ts';

const address = '/api/repositories/acme/widgets';
const sourcePath = 'pkg/value.ts';
const endpoints = ['source', 'tree', 'map', 'map/files'] as const;
type Endpoint = typeof endpoints[number];
const text = (marker: string) => "export const value = '" + marker + "';";
const cookies = (visitor: string) => ({ cookie: visitorCookieName + '=' + visitor });

function route(endpoint: Endpoint, revision: string, overlay?: number) {
  const query = new URLSearchParams({ revision });
  if (endpoint === 'source') {
    query.set('path', sourcePath);
    query.set('start', '1');
    query.set('end', '1');
  } else if (endpoint === 'tree') query.set('path', 'pkg');
  else if (endpoint === 'map/files') query.set('package', 'pkg');
  if (overlay !== undefined) query.set('merge', String(overlay));
  return address + '/' + endpoint + '?' + query.toString();
}

function assertRead(endpoint: Endpoint, body: any, revision: string, marker: string) {
  assert.equal(body.revision, revision);
  switch (endpoint) {
    case 'source':
      assert.deepEqual(body.lines, [{ number: 1, text: text(marker) }]);
      break;
    case 'tree':
      assert.ok(body.entries.some((entry: { path: string }) => entry.path === sourcePath));
      break;
    case 'map':
      assert.ok(body.nodes.some((node: { id: string }) => node.id === 'pkg'));
      break;
    case 'map/files':
      assert.ok(body.files.includes(sourcePath));
      break;
  }
}

test('strict local revision reads require a current catalogue pin before Git or cached data', {
  skip: process.platform !== 'linux',
  timeout: 90_000,
}, async t => {
  const root = mkdtempSync(join(tmpdir(), 'catalogued-pins-'));
  const source = createSourceRepository();
  const store = openStore(':memory:', [], { verifiedRuntime: true });
  const previousPath = process.env.PATH, previousCounter = process.env.REPO_MASTER_TEST_PIN_GIT_COUNTER;
  const shutdown: Array<() => Promise<void>> = [];
  let release: (() => void) | undefined, artifactPath: string | undefined;
  t.after(async () => {
    if (previousPath === undefined) delete process.env.PATH; else process.env.PATH = previousPath;
    if (previousCounter === undefined) delete process.env.REPO_MASTER_TEST_PIN_GIT_COUNTER;
    else process.env.REPO_MASTER_TEST_PIN_GIT_COUNTER = previousCounter;
    for (const close of shutdown) await close();
    if (artifactPath) forgetWorkspaces(artifactPath);
    release?.();
    store.close();
    source.remove();
    rmSync(root, { recursive: true, force: true });
  });

  // The first two pins belong to an old ready PR; the next is a usable
  // submitted-patch comparison. Head-only pins intentionally have no PR role.
  const before = source.commit({
    'package.json': '{"workspaces":["pkg"]}',
    'pkg/package.json': '{"name":"fixture-pkg"}',
    [sourcePath]: text('before') + '\n',
  }, 'Initial');
  const change = (marker: string) => source.commit({ [sourcePath]: text(marker) + '\n' }, 'Change ' + marker);
  const landed = change('landed');
  const partial = change('partial');
  const head = change('current-head');
  const next = change('future-head');
  gitIn(source.dir, 'checkout', '--quiet', '-b', 'other-branch', before);
  const foreign = change('other-branch-only');
  const queued = change('queued-pr-only');
  const failed = change('failed-pr-only');
  gitIn(source.dir, 'checkout', '--quiet', 'main');
  const fixturePins = [before, landed, partial, head, next, foreign, queued, failed];
  assert.equal(new Set(fixturePins).size, fixturePins.length);
  // Independent native oracle: the denied revisions really are resident.
  for (const revision of fixturePins) assert.equal(gitIn(source.dir, 'cat-file', '-t', revision), 'commit');

  const imported = store.enqueueImport({ owner: 'acme', name: 'widgets', defaultBranch: 'main', upstreamId: 701 }, 1);
  const job = store.claimJob(2, 1000);
  assert.ok(job && job.id === imported.jobId && store.completeJob(job,2));
  store.setBrowsable(imported.repositoryId, head);
  store.saveMerge(imported.repositoryId, {
    number: 7, url: 'https://github.com/acme/widgets/pull/7', before, landed, status: 'ready', basis: 'squash',
  });
  store.saveMerge(imported.repositoryId, {
    number: 8, url: 'https://github.com/acme/widgets/pull/8', before: landed, landed: partial,
    status: 'partial', basis: 'submitted-patch',
  });
  store.saveMerge(imported.repositoryId, {
    number: 9, url: 'https://github.com/acme/widgets/pull/9', before, landed: queued, status: 'queued',
  });
  store.saveMerge(imported.repositoryId, {
    number: 10, url: 'https://github.com/acme/widgets/pull/10', before, landed: failed, status: 'failed',
  });
  const binding = store.accessIdentity('acme', 'widgets');
  const member = newVisitorId(), stranger = newVisitorId();
  assert.ok(binding && store.addBound(member, binding));
  artifactPath = localRepositoryPath(root, binding);
  mkdirSync(dirname(artifactPath), { recursive: true });
  symlinkSync(source.dir, artifactPath);
  release = registerLocalGitCheckout(artifactPath);
  const gitDirectory = join(root, 'bin');
  mkdirSync(gitDirectory);
  const counter = join(root, 'git-count.txt');
  writeFileSync(counter, '');
  writeFileSync(join(gitDirectory, 'git'), [
    '#!/bin/sh',
    'printf "git\\n" >> "$REPO_MASTER_TEST_PIN_GIT_COUNTER"',
    'exec /usr/bin/git "$@"',
    '',
  ].join('\n'), { mode: 0o700 });
  process.env.PATH = gitDirectory + delimiter + (previousPath ?? '/usr/bin:/bin');
  process.env.REPO_MASTER_TEST_PIN_GIT_COUNTER = counter;
  const gitCalls = () => readFileSync(counter, 'utf8').trim().split('\n').filter(Boolean).length;

  let upstreamReads = 0;
  const github = createPublicGithubClient({ fetch: async input => {
    const observed = new URL(String(input));
    assert.equal(observed.origin, 'https://api.github.com');
    assert.equal(observed.pathname, '/repos/acme/widgets');
    upstreamReads++;
    return Response.json({ id: 701, owner: { login: 'acme' }, name: 'widgets',
      full_name: 'acme/widgets', default_branch: 'main', private: false, visibility: 'public' });
  }});
  const checker = createRepositoryProofChecker({ store, github });
  const app = createApp({ store, visitors: store, repositoryAccess: { store, checker }, gitRoot: root });
  shutdown.push(() => app.close());
  const access = await app.inject({ method: 'POST', url: address + '/access', headers: cookies(member) });
  assert.equal(access.statusCode, 200, access.body);
  const readsBefore = upstreamReads;
  const get = (endpoint: Endpoint, revision: string, visitor = member, overlay?: number) =>
    app.inject({ url: route(endpoint, revision, overlay), headers: cookies(visitor) });

  const deny = async (endpoint: Endpoint, revision: string, overlay?: number) => {
    const count = gitCalls();
    const response = await get(endpoint, revision, member, overlay);
    assert.equal(response.statusCode, 404, endpoint + ': ' + response.body);
    assert.deepEqual(response.json(), { error: 'Unknown revision' });
    assert.equal(response.headers.etag, undefined);
    assert.equal(gitCalls(), count, endpoint + ' must not start Git for an unlisted revision');
  };
  const absent40 = 'f'.repeat(40), absent64 = 'f'.repeat(64);
  for (const endpoint of endpoints) await t.test(endpoint + ' distinguishes recorded from resident revision pins', async () => {
    const count = gitCalls();
    for (const [revision, marker] of [[before, 'before'], [landed, 'landed'], [partial, 'partial'], [head, 'current-head']]) {
      const response = await get(endpoint, revision);
      assert.equal(response.statusCode, 200, endpoint + ': ' + response.body);
      assertRead(endpoint, response.json(), revision, marker);
    }
    assert.ok(gitCalls() > count, endpoint + ' positive control must observe native Git reads');
    for (const revision of [foreign, queued, failed, next, absent40, absent64]) await deny(endpoint, revision);

    const stoppedAt = gitCalls();
    for (const revision of ['HEAD', head.slice(0, 12), head.toUpperCase()]) {
      const malformed = await get(endpoint, revision);
      assert.equal(malformed.statusCode, 400, malformed.body);
    }
    const unknownMember = await get(endpoint, head, stranger);
    assert.equal(unknownMember.statusCode, 404);
    const conditional = await app.inject({
      url: route(endpoint, foreign), headers: { ...cookies(member), 'if-none-match': '"old-fixture-representation"' },
    });
    assert.equal(conditional.statusCode, 404, conditional.body);
    assert.deepEqual(conditional.json(), { error: 'Unknown revision' });
    assert.equal(conditional.headers.etag, undefined);
    const headersOnly = await app.inject({ method: 'HEAD', url: route(endpoint, foreign), headers: cookies(member) });
    assert.equal(headersOnly.statusCode, 404);
    assert.equal(headersOnly.body, '');
    assert.equal(gitCalls(), stoppedAt);
  });

  await t.test('older PR overlay remains independent of head pin; warmed map cannot outlive the catalogue', async () => {
    const overlaid = await get('map', head, member, 7);
    assert.equal(overlaid.statusCode, 200, overlaid.body);
    const shown = overlaid.json();
    assert.equal(shown.revision, head);
    assert.ok(shown.nodes.some((node: { id: string; role?: string; changedFiles?: number }) =>
      node.id === 'pkg' && node.role === 'changed' && node.changedFiles === 1));
    // A usable overlay cannot confer authority for a foreign resident revision.
    await deny('map', foreign, 7);

    store.setBrowsable(imported.repositoryId, next);
    for (const endpoint of endpoints) await deny(endpoint, head);
    const conditional = await app.inject({ url: route('map', head),
      headers: { ...cookies(member), 'if-none-match': '"old-fixture-representation"' } });
    assert.equal(conditional.statusCode, 404, conditional.body);
    assert.deepEqual(conditional.json(), { error: 'Unknown revision' });
    assert.equal(conditional.headers.etag, undefined);
    for (const endpoint of endpoints) {
      const response = await get(endpoint, next);
      assert.equal(response.statusCode, 200, response.body);
      assertRead(endpoint, response.json(), next, 'future-head');
      const older = await get(endpoint, landed);
      assert.equal(older.statusCode, 200, older.body);
      assertRead(endpoint, older.json(), landed, 'landed');
    }
  });

  await t.test('legacy local library reads retain their existing resident revision behavior', async () => {
    const legacyPath = join(root, 'acme', 'widgets.git');
    mkdirSync(dirname(legacyPath), { recursive: true });
    symlinkSync(source.dir, legacyPath);
    const legacy = createApp({ gitRoot: root, catalog: [{
      owner: 'acme', name: 'widgets', defaultBranch: 'main', headRevision: next, merges: [],
    }] });
    try {
      for (const endpoint of endpoints) {
        const response = await legacy.inject(route(endpoint, foreign));
        assert.equal(response.statusCode, 200, response.body);
        assertRead(endpoint, response.json(), foreign, 'other-branch-only');
      }
    } finally { await legacy.close(); forgetWorkspaces(legacyPath); }
  });

  await t.test('an absent checkout cannot distinguish unlisted revision IDs from one another', async () => {
    // Remove only the fixture symlink, not its source or the registered identity.
    unlinkSync(artifactPath!);
    for (const endpoint of endpoints) {
      for (const revision of [foreign, absent40]) await deny(endpoint, revision);
      const count = gitCalls();
      const recorded = await get(endpoint, next);
      assert.equal(recorded.statusCode, 503, recorded.body);
      assert.equal(gitCalls(), count);
    }
  });
  assert.equal(upstreamReads, readsBefore, 'passive reads must not contact the remote authority');
});
