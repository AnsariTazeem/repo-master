import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test, type TestContext } from 'node:test';
import { createApp } from '../src/server/app.ts';
import { createRepositoryProofChecker } from '../src/server/jobs/repository-visibility.ts';
import { createPublicGithubClient, type CatalogSource, type RepositoryMemberScope } from '../src/server/repositories/index.ts';
import { openStore } from '../src/server/store/store.ts';
import { newVisitorId, visitorCookieName } from '../src/server/visitors/index.ts';
import { mockGithubFetch } from './support/mock-github.ts';

type Kind = 'catalogue' | 'compatibility' | 'exact-control';
type Phase = 'before-snapshot' | 'after-snapshot' | 'expire-after-snapshot' | 'membership-at-write';

/** Generated metadata-only app and ordinary lifecycle replacement, two SQLite
 * connections to the same disposable database. No external service or source
 * content. The boundary hook only interleaves a normal catalogue operation
 * with a completed normal repository retirement/reimport. */
async function scenario(t: TestContext, kind: Kind, phase: Phase) {
  t.mock.method(globalThis, 'fetch', async () => { throw new Error('External fetch is forbidden in the fixture.'); });
  const root = mkdtempSync(join(tmpdir(), 'repo-master-recency-race-'));
  const database = join(root, 'state.sqlite');
  const store = openStore(database, [], { verifiedRuntime: true });
  const writer = openStore(database, [], { verifiedRuntime: true });
  const inspect = new DatabaseSync(database, { readOnly: true });
  const owner = 'fixture', name = 'recency', pair = owner + '/' + name;
  const request = { owner, name, defaultBranch: 'main', branch: 'main', upstreamId: 101 };
  const initial = store.enqueueImport(request, 100);
  const original = store.accessIdentity(owner, name)!;
  assert.ok(original && original.repositoryId === initial.repositoryId);
  const visitor = newVisitorId(), nextVisitor = newVisitorId();
  assert.ok(store.addBound(visitor, original));
  const originalMember = store.memberIdentity(visitor, owner, name)!;
  assert.ok(originalMember);
  store.saveMerge(initial.repositoryId, { number: 1, url: 'https://github.com/fixture/recency/pull/1',
    before: 'a'.repeat(40), landed: 'b'.repeat(40), basis: 'merge-commit', status: 'ready',
    mergedAt: '2026-01-01T00:00:00Z' });
  store.setRepositoryStatus(initial.repositoryId, 'ready');
  const remote = mockGithubFetch({ ['/repos/' + pair]: {
    id: 101, owner: { login: owner }, name, full_name: pair, default_branch: 'main', private: false, visibility: 'public',
  } });
  let wall = Date.now(), tick = 0;
  const proof = createRepositoryProofChecker({ store, github: createPublicGithubClient({ fetch: remote.fetch }),
    now: () => wall, monotonicNow: () => tick, ttlMs: 60_000, timeoutMs: 5000, retryMs: 1 });
  // #90+ exact selected-merge query is the control. The compatibility
  // adapter disables only that optional reader, as its existing test does.
  const source: CatalogSource = kind === 'compatibility' ? { ...store, memberMerge: undefined } : store;
  const app = createApp({ store: source, visitors: store, repositoryAccess: { store, checker: proof } });
  t.after(async () => {
    await app.close(); inspect.close(); writer.close(); store.close();
    rmSync(root, { recursive: true, force: true });
  });
  const headers = { cookie: visitorCookieName + '=' + visitor };
  const recency = (id: number) => inspect.prepare('SELECT last_used_at FROM repositories WHERE id=?').get(id)?.last_used_at;
  const verified = await app.inject({ method: 'POST', url: '/api/repositories/' + pair + '/access', headers });
  assert.equal(verified.statusCode, 200, verified.body);
  const checkCalls = remote.calls.length, originalStamp = recency(initial.repositoryId);
  const race: { replacement?: NonNullable<ReturnType<typeof writer.accessIdentity>>; expired?: boolean; membershipEpoch?: number } = {};
  function replaceAddress() {
    assert.equal(race.replacement, undefined);
    assert.ok(writer.retireIdentity(original.repositoryId, original.artifactKey));
    const newRow = writer.enqueueImport(request, 200);
    const replacement = writer.accessIdentity(owner, name);
    assert.ok(replacement);
    race.replacement = replacement;
    assert.equal(replacement.repositoryId, newRow.repositoryId);
    assert.notEqual(replacement.repositoryId, original.repositoryId);
    assert.notEqual(replacement.artifactKey, original.artifactKey);
    assert.ok(writer.addBound(nextVisitor, replacement));
    assert.equal(writer.memberIdentity(visitor, owner, name), undefined);
    assert.equal(recency(replacement.repositoryId), 200);
  }
  function afterSnapshot() {
    if (phase === 'expire-after-snapshot') {
      wall += 60_001; tick += 60_001; race.expired = true;
    } else replaceAddress();
  }
  let armed = true;
  if (phase === 'membership-at-write') {
    const touch = source.touchRepository!;
    source.touchRepository = (...args) => {
      if (armed) {
        armed = false;
        // Same artifact/address, but a different persisted visitor membership
        // generation between the HTTP recheck and the actual recency SQL.
        assert.ok(writer.remove(visitor, owner, name));
        assert.ok(writer.addBound(visitor, original));
        const rebound = writer.memberIdentity(visitor, owner, name)!;
        assert.ok(rebound);
        assert.equal(rebound.artifactKey, original.artifactKey);
        assert.notEqual(rebound.membershipEpoch, originalMember.membershipEpoch);
        race.membershipEpoch = rebound.membershipEpoch;
      }
      touch(...args);
    };
  } else if (kind === 'exact-control') {
    const selected = source.memberMerge!;
    source.memberMerge = (scope, number) => {
      const row = selected(scope, number);
      if (armed) {
        armed = false;
        assert.equal(row?.repository.artifactKey, original.artifactKey);
        afterSnapshot();
      }
      return row;
    };
  } else {
    const list = source.repositories;
    source.repositories = () => {
      if (!armed) return list();
      armed = false;
      if (phase === 'before-snapshot') {
        replaceAddress();
        return list();
      }
      const old = list();
      assert.equal(old.find(row => row.owner === owner && row.name === name)?.artifactKey, original.artifactKey);
      afterSnapshot();
      return old;
    };
  }
  const route = '/api/repositories/' + pair + '/merges' + (kind === 'catalogue' ? '' : '/1');
  const result = await app.inject({ url: route, headers });
  assert.equal(armed, false, 'the original valid read reached the intended boundary');
  assert.deepEqual(Object.keys(result.json()), ['error']);
  assert.equal(result.headers['cache-control'], 'private, no-store');
  assert.equal(result.headers['x-repository-scope'], undefined);
  assert.equal(result.headers.etag, undefined);
  assert.equal(remote.calls.length, checkCalls, 'passive read never renews the original proof');
  if (phase === 'expire-after-snapshot') {
    assert.ok(race.expired);
    assert.equal(result.statusCode, 503);
    assert.equal(result.headers['x-repository-access'], 'verify');
    assert.deepEqual(writer.memberIdentity(visitor, owner, name), originalMember);
    assert.equal(recency(initial.repositoryId), originalStamp, 'expired original read must not touch recency');
  } else if (phase === 'membership-at-write') {
    assert.ok(race.membershipEpoch !== undefined);
    assert.equal(result.statusCode, 503);
    assert.equal(result.headers['x-repository-access'], 'verify');
    assert.equal(writer.memberIdentity(visitor, owner, name)?.membershipEpoch, race.membershipEpoch);
    assert.equal(recency(initial.repositoryId), originalStamp, 'superseded same-artifact member must not touch recency');
  } else {
    const replacement = race.replacement;
    assert.ok(replacement);
    assert.equal(result.statusCode, 409, 'the retired original saved address requires reopen, never returns metadata');
    assert.equal(recency(initial.repositoryId), originalStamp, 'retired artifact recency unchanged');
    assert.equal(recency(replacement.repositoryId), 200, 'rejected original read must not touch replacement recency');
  }
}

for (const kind of ['catalogue', 'compatibility'] as const) {
  for (const phase of ['before-snapshot', 'after-snapshot'] as const) {
    test(`rejected ${kind} read does not touch a replacement at ${phase}`, t => scenario(t, kind, phase));
  }
}
test('the existing exact selected reader also retains replacement recency', t => scenario(t, 'exact-control', 'after-snapshot'));

for (const kind of ['catalogue', 'compatibility', 'exact-control'] as const) {
  test(`expired original grant after ${kind} snapshot has no recency side effect`, t => scenario(t, kind, 'expire-after-snapshot'));
}
test('membership replacement at the exact selected recency write cannot touch the same artifact', t =>
  scenario(t, 'exact-control', 'membership-at-write'));

/** The membership predicate belongs to the same update statement, not a prior
 * read that a second store can invalidate before the write lock is taken. */
test('stored recency uses one indexed exact-member write and rejects inconsistent or superseded scopes', t => {
  const root = mkdtempSync(join(tmpdir(), 'repo-master-recency-member-'));
  const database = join(root, 'state.sqlite');
  const store = openStore(database, [], { verifiedRuntime: true });
  const writer = openStore(database, [], { verifiedRuntime: true });
  const inspect = new DatabaseSync(database, { readOnly: true });
  t.after(() => { inspect.close(); writer.close(); store.close(); rmSync(root, { recursive: true, force: true }); });
  const request = { owner: 'fixture', name: 'member', branch: 'main', defaultBranch: 'main', upstreamId: 202 };
  const row = store.enqueueImport(request, 100);
  const identity = store.accessIdentity(request.owner, request.name)!;
  const visitorId = newVisitorId();
  assert.ok(store.addBound(visitorId, identity));
  const member = store.memberIdentity(visitorId, request.owner, request.name)!;
  assert.ok(member);
  const scope: RepositoryMemberScope = { visitorId, member };
  // The test-only widened signature permits reproducing the old baseline.
  const touch = store.touchRepository as (owner: string, name: string, now: number, artifactKey?: string, scope?: RepositoryMemberScope) => void;
  const recency = () => inspect.prepare('SELECT last_used_at FROM repositories WHERE id=?').get(row.repositoryId)?.last_used_at;
  const statements: string[] = [];
  const prepare = DatabaseSync.prototype.prepare;
  t.mock.method(DatabaseSync.prototype, 'prepare', function(this: DatabaseSync, sql: string) {
    if (sql.startsWith('UPDATE repositories SET last_used_at')) statements.push(sql);
    return prepare.call(this, sql);
  });
  touch(member.owner, member.name, 150, member.artifactKey, scope);
  assert.equal(recency(), 150);
  assert.equal(statements.length, 1);
  assert.match(statements[0], /visitor_saved_repository_addresses/);
  const plan = inspect.prepare('EXPLAIN QUERY PLAN ' + statements[0]).all(150, member.owner, member.name, member.artifactKey,
    member.repositoryId, member.upstreamId, visitorId, member.membershipEpoch).map(p => String(p.detail));
  assert.ok(plan.length > 0);
  assert.ok(plan.every(detail => !/\bSCAN (repositories|s|c|a)\b/i.test(detail)), plan.join('\n'));
  touch(member.owner, member.name, 160, undefined, scope);
  touch(member.owner, member.name, 170, member.artifactKey, { ...scope, member: { ...member, artifactKey: 'wrong' } });
  assert.equal(recency(), 150, 'scope mismatch never falls back to slug-only recency');
  assert.ok(writer.remove(visitorId, member.owner, member.name));
  assert.ok(writer.addBound(visitorId, identity));
  const current = writer.memberIdentity(visitorId, member.owner, member.name)!;
  assert.ok(current); assert.notEqual(current.membershipEpoch, member.membershipEpoch);
  touch(member.owner, member.name, 180, member.artifactKey, scope);
  assert.equal(recency(), 150, 'original epoch is no longer current at the statement write');
  touch(current.owner, current.name, 190, current.artifactKey, { visitorId, member: current });
  assert.equal(recency(), 190, 'new verified membership retains existing recency behavior');
});
