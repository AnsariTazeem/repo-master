import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import { test } from 'node:test';
import { createApp } from '../src/server/app.ts';
import { registerLocalGitCheckout } from '../src/server/git/public-fetch-policy.ts';
import { createRepositoryProofChecker } from '../src/server/jobs/repository-visibility.ts';
import { localRepositoryPath } from '../src/server/merges/index.ts';
import { createPublicGithubClient } from '../src/server/repositories/github.ts';
import type { CatalogSource, MergeRecord } from '../src/server/repositories/index.ts';
import { openStore } from '../src/server/store/store.ts';
import { newVisitorId, visitorCookieName } from '../src/server/visitors/index.ts';
import { createSourceRepository, gitIn } from './support/blobless-repo.ts';

const repository = 'acme/widgets';
const address = '/api/repositories/' + repository + '/merges/';
const path = 'src/value.ts';
const binaryPath = 'asset.bin';
const unchangedPath = 'unchanged.txt';
const reason = 'The merged pull request comparison is not available.';
const fixtureReason = 'Fixture-specific import failure detail';
const cookies = (visitor: string) => ({ cookie: visitorCookieName + '=' + visitor });
const route = (number: number, file?: string) => address + number + '/files' + (file === undefined ? '' : '?' + new URLSearchParams({ path: file }));

test('strict file patches require the exact selected usable comparison role and valid pins', {
  skip: process.platform !== 'linux',
  timeout: 90_000,
}, async t => {
  const root = mkdtempSync(join(tmpdir(), 'selected-patch-role-'));
  const source = createSourceRepository();
  const store = openStore(':memory:', [], { verifiedRuntime: true });
  const previousPath = process.env.PATH, previousCounter = process.env.REPO_MASTER_TEST_PATCH_GIT_COUNTER;
  const shutdown: Array<() => Promise<void>> = [];
  let release: (() => void) | undefined;
  t.after(async () => {
    if (previousPath === undefined) delete process.env.PATH; else process.env.PATH = previousPath;
    if (previousCounter === undefined) delete process.env.REPO_MASTER_TEST_PATCH_GIT_COUNTER;
    else process.env.REPO_MASTER_TEST_PATCH_GIT_COUNTER = previousCounter;
    for (const close of shutdown) await close();
    release?.();
    store.close();
    source.remove();
    rmSync(root, { recursive: true, force: true });
  });

  const text = (marker: string) => "export const value = '" + marker + "';\n";
  const before = source.commit({ [path]: text('before'), [unchangedPath]: 'unchanged\n', [binaryPath]: Buffer.from([0, 1]) }, 'Initial');
  const landed = source.commit({ [path]: text('landed'), [binaryPath]: Buffer.from([0, 2, 3]) }, 'Ready change');
  const partial = source.commit({ [path]: text('partial') }, 'Submitted change');
  gitIn(source.dir, 'checkout', '--quiet', '-b', 'other-branch', before);
  const foreign = source.commit({ [path]: text('foreign-only') }, 'Other branch');
  gitIn(source.dir, 'checkout', '--quiet', 'main');
  const pins = [before, landed, partial, foreign];
  assert.equal(new Set(pins).size, pins.length);
  for (const revision of pins) assert.equal(gitIn(source.dir, 'cat-file', '-t', revision), 'commit');
  const absent40 = 'f'.repeat(40), absent64 = 'f'.repeat(64);
  assert.ok(!pins.includes(absent40) && !pins.includes(absent64));
  const nativeLines = (base: string, tip: string) => gitIn(source.dir, 'diff', '--no-ext-diff', '--no-textconv', '--no-renames',
    '--no-color', '--unified=3', base, tip, '--', path).split('\n');

  const imported = store.enqueueImport({ owner: 'acme', name: 'widgets', defaultBranch: 'main', upstreamId: 703 }, 1);
  const job = store.claimJob(2, 1000);
  assert.ok(job && job.id === imported.jobId && store.completeJob(job,2));
  store.setBrowsable(imported.repositoryId, partial);
  const record = (number: number, base: string, tip: string, status: MergeRecord['status'], extra: Partial<MergeRecord> = {}): MergeRecord =>
    ({ number, url: 'https://github.com/' + repository + '/pull/' + number, before: base, landed: tip, status, ...extra });
  const rows = [
    record(7, before, landed, 'ready', { basis: 'squash' }),
    record(8, landed, partial, 'partial', { basis: 'submitted-patch' }),
    record(9, before, foreign, 'queued', { reason: fixtureReason }),
    record(10, before, foreign, 'importing', { reason: fixtureReason }),
    record(11, before, foreign, 'failed', { reason: fixtureReason }),
    record(12, before, foreign, 'queued', { reason: fixtureReason }), // adapter projects browsable below
    record(13, before, landed, 'queued', { reason: fixtureReason }),
    record(14, before, landed, 'failed', { reason: fixtureReason }),
    record(15, absent40, absent64, 'failed', { reason: fixtureReason }),
    record(16, 'HEAD', landed, 'ready'),
    record(17, before, 'refs/heads/main', 'partial'),
    record(18, before + '\n', landed, 'ready'),
    record(19, '', landed.toUpperCase(), 'partial'),
    record(20, before, landed + '\r\n', 'ready'),
    record(21, before, foreign, 'ready'), // adapter projects absent status below
  ];
  for (const merge of rows) store.saveMerge(imported.repositoryId, merge);
  const binding = store.accessIdentity('acme', 'widgets');
  const member = newVisitorId(), stranger = newVisitorId();
  assert.ok(binding && store.addBound(member, binding));
  const artifactPath = localRepositoryPath(root, binding);
  mkdirSync(dirname(artifactPath), { recursive: true });
  symlinkSync(source.dir, artifactPath);
  release = registerLocalGitCheckout(artifactPath);

  // SQLite currently does not admit browsable merge rows and its saveMerge
  // defaults missing status to ready. Test defensive handling of these two
  // projections without bypassing original member/identity selection.
  const adapterReads = new Set<number>();
  const selectedStore: CatalogSource = {
    ...store,
    memberMerge(scope, number) {
      const selected = store.memberMerge(scope, number);
      if (!selected) return undefined;
      if (number === 12) {
        adapterReads.add(number);
        return { ...selected, merge: { ...selected.merge, status: 'browsable' } };
      }
      if (number === 21) {
        adapterReads.add(number);
        const { status: _status, ...merge } = selected.merge;
        return { ...selected, merge };
      }
      return selected;
    },
  };

  const gitDirectory = join(root, 'bin');
  mkdirSync(gitDirectory);
  const counter = join(root, 'git-count.txt');
  writeFileSync(counter, '');
  writeFileSync(join(gitDirectory, 'git'), [
    '#!/bin/sh',
    'printf "git\\n" >> "$REPO_MASTER_TEST_PATCH_GIT_COUNTER"',
    'exec /usr/bin/git "$@"',
    '',
  ].join('\n'), { mode: 0o700 });
  process.env.PATH = gitDirectory + delimiter + (previousPath ?? '/usr/bin:/bin');
  process.env.REPO_MASTER_TEST_PATCH_GIT_COUNTER = counter;
  const gitCalls = () => readFileSync(counter, 'utf8').trim().split('\n').filter(Boolean).length;

  let unexpectedFetches = 0, upstreamReads = 0;
  t.mock.method(globalThis, 'fetch', async () => {
    unexpectedFetches++;
    throw new Error('Only inline fixture transport is allowed');
  });
  const github = createPublicGithubClient({ fetch: async input => {
    const url = new URL(String(input));
    assert.equal(url.origin, 'https://api.github.com');
    assert.equal(url.pathname, '/repos/acme/widgets');
    upstreamReads++;
    return Response.json({ id: 703, owner: { login: 'acme' }, name: 'widgets',
      full_name: repository, default_branch: 'main', private: false, visibility: 'public' });
  }});
  const checker = createRepositoryProofChecker({ store, github });
  const app = createApp({ store: selectedStore, visitors: store, repositoryAccess: { store, checker }, gitRoot: root });
  shutdown.push(() => app.close());
  const access = await app.inject({ method: 'POST', url: '/api/repositories/' + repository + '/access', headers: cookies(member) });
  assert.equal(access.statusCode, 200, access.body);
  const readsBefore = upstreamReads;
  const get = (number: number, file = path, visitor = member) => app.inject({ url: route(number, file), headers: cookies(visitor) });

  const assertPatch = (body: any, number: number, base: string, tip: string) => {
    assert.equal(body.state, 'available');
    assert.equal(body.repository, repository);
    assert.equal(body.merge, number);
    assert.equal(body.path, path);
    assert.deepEqual(body.comparison, { before: base, landed: tip });
    assert.equal(body.status, 'M');
    const expected = nativeLines(base, tip);
    const firstHunk = expected.findIndex(line => line.startsWith('@@'));
    assert.ok(firstHunk >= 0);
    const rawLines = expected.slice(firstHunk).filter(line => /^[ +\-]/.test(line));
    assert.deepEqual(body.hunks.flatMap((hunk: { lines: { kind: string; text: string }[] }) => hunk.lines.map(line =>
      (line.kind === 'context' ? ' ' : line.kind === 'add' ? '+' : '-') + line.text)), rawLines);
    assert.ok(body.hunks.flatMap((hunk: { lines: { kind: string }[] }) => hunk.lines).some((line: { kind: string }) => line.kind === 'add'));
  };
  const unavailable = (number: number, base: string, tip: string, file = path) =>
    ({ repository, merge: number, comparison: { before: base, landed: tip }, path: file, state: 'unavailable', reason });
  const deny = async (number: number, base: string, tip: string, file = path) => {
    const count = gitCalls();
    const response = await get(number, file);
    assert.equal(response.statusCode, 200, response.body);
    assert.deepEqual(response.json(), unavailable(number, base, tip, file));
    assert.equal(response.headers.etag, undefined);
    assert.equal(response.headers['cache-control'], 'private, no-store');
    assert.equal(gitCalls(), count, 'ineligible selected comparison must not reach Git: #' + number);
    assert.equal(upstreamReads, readsBefore);
    assert.equal(unexpectedFetches, 0);
  };

  await t.test('ready and partial submitted comparisons retain native patch and unchanged-path behavior', async () => {
    const count = gitCalls();
    const ready = await get(7);
    assert.equal(ready.statusCode, 200, ready.body);
    assertPatch(ready.json(), 7, before, landed);
    const submitted = await get(8);
    assert.equal(submitted.statusCode, 200, submitted.body);
    assertPatch(submitted.json(), 8, landed, partial);
    const binary = await get(7, binaryPath);
    assert.equal(binary.statusCode, 200, binary.body);
    assert.equal(binary.json().state, 'binary');
    assert.deepEqual(binary.json().sizes, { before: 2, after: 3 });
    for (const file of [unchangedPath, 'does-not-exist.ts', '../value.ts', '*.ts']) {
      const response = await get(7, file);
      assert.equal(response.statusCode, 404, response.body);
    }
    assert.ok(gitCalls() > count, 'allowed comparisons must exercise the native Git tripwire');
  });

  for (const [number, role] of [[9, 'queued'], [10, 'importing'], [11, 'failed'], [12, 'browsable'],
    [13, 'queued sharing ready pins'], [14, 'failed sharing ready pins'], [15, 'failed with absent pins'], [21, 'missing status']] as const) {
    await t.test(role + ' selected role cannot expose a patch', async () => {
      const row = rows.find(merge => merge.number === number)!;
      await deny(number, row.before, row.landed);
      await deny(number, row.before, row.landed, 'does-not-exist.ts');
      if (number === 13 || number === 14) await deny(number, row.before, row.landed, binaryPath);
      if (number === 12 || number === 21) assert.ok(adapterReads.has(number));
    });
  }

  for (const [number, validBefore, validLanded] of [
    [16, '', landed], [17, before, ''], [18, '', landed], [19, '', ''], [20, before, ''],
  ] as const) await t.test('malformed selected pin is blanked independently: #' + number, async () => {
    await deny(number, validBefore, validLanded);
  });

  await t.test('conditional, HEAD, request validation and metadata retain their existing contracts', async () => {
    const count = gitCalls();
    const conditional = await app.inject({ url: route(13, path),
      headers: { ...cookies(member), 'if-none-match': '"old-fixture-patch"' } });
    assert.equal(conditional.statusCode, 200, conditional.body);
    assert.deepEqual(conditional.json(), unavailable(13, before, landed));
    assert.equal(conditional.headers.etag, undefined);
    const headersOnly = await app.inject({ method: 'HEAD', url: route(13, path), headers: cookies(member) });
    assert.equal(headersOnly.statusCode, 200);
    assert.equal(headersOnly.body, '');
    assert.equal(headersOnly.headers.etag, undefined);
    for (const number of [7, 13]) {
      const missing = await app.inject({ url: route(number), headers: cookies(member) });
      const empty = await get(number, '');
      assert.equal(missing.statusCode, 400, missing.body);
      assert.equal(empty.statusCode, 400, empty.body);
    }
    for (const number of [0, 999]) {
      const unknown = await get(number);
      assert.equal(unknown.statusCode, 404, unknown.body);
      assert.deepEqual(unknown.json(), { error: 'Unknown merged pull request' });
    }
    const other = await get(7, path, stranger);
    assert.equal(other.statusCode, 404, other.body);

    // This endpoint hardens file data only, not the existing exact PR metadata
    // or status projections which already have distinct response contracts.
    const metadata = await app.inject({ url: address + 9, headers: cookies(member) });
    assert.equal(metadata.statusCode, 200, metadata.body);
    assert.equal(metadata.json().merge.status, 'queued');
    assert.equal(metadata.json().merge.before, before);
    assert.equal(metadata.json().merge.landed, foreign);
    assert.equal(metadata.json().merge.reason, fixtureReason);
    const waiting = await app.inject({ url: address + 9 + '/status', headers: cookies(member) });
    assert.equal(waiting.statusCode, 409, waiting.body);
    assert.deepEqual(waiting.json(), { error: fixtureReason });
    const failed = await app.inject({ url: address + 11 + '/status', headers: cookies(member) });
    assert.equal(failed.statusCode, 200, failed.body);
    assert.deepEqual(failed.json(), { repository, merge: 11, status: 'failed', reason: fixtureReason });
    const ready = await app.inject({ url: address + 7 + '/status', headers: cookies(member) });
    assert.equal(ready.statusCode, 200, ready.body);
    assert.deepEqual(ready.json(), { repository, merge: 7, status: 'inventory-ready' });
    assert.equal(gitCalls(), count);
  });

  await t.test('legacy no-access local library retains existing file patch behavior', async () => {
    const legacyPath = join(root, 'acme', 'widgets.git');
    mkdirSync(dirname(legacyPath), { recursive: true });
    symlinkSync(source.dir, legacyPath);
    const legacy = createApp({ gitRoot: root, catalog: [{
      owner: 'acme', name: 'widgets', defaultBranch: 'main', merges: [
        record(7, before, landed, undefined),
        record(13, before, landed, 'queued'),
      ],
    }] });
    try {
      for (const number of [7, 13]) {
        const response = await legacy.inject(route(number, path));
        assert.equal(response.statusCode, 200, response.body);
        assertPatch(response.json(), number, before, landed);
      }
    } finally { await legacy.close(); }
  });

  await t.test('missing checkout cannot distinguish the underlying presence of denied pins', async () => {
    unlinkSync(artifactPath);
    for (const number of [9, 13, 15]) {
      const row = rows.find(merge => merge.number === number)!;
      await deny(number, row.before, row.landed);
    }
    const count = gitCalls();
    const ready = await get(7);
    assert.equal(ready.statusCode, 200, ready.body);
    assert.deepEqual(ready.json(), { repository, merge: 7, comparison: { before, landed }, path,
      state: 'unavailable', reason: 'No local Git data is available for ' + repository + '.' });
    assert.equal(gitCalls(), count);
  });
  assert.equal(unexpectedFetches, 0);
  assert.equal(upstreamReads, readsBefore);
});
