import { strict as assert } from 'node:assert';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test, type TestContext } from 'node:test';
import { indexerVersion } from '../src/server/indexing/index.ts';
import { createImportService } from '../src/server/jobs/import-service.ts';
import { localRepositoryPath } from '../src/server/merges/index.ts';
import type { GithubClient } from '../src/server/repositories/github.ts';
import { openStore } from '../src/server/store/store.ts';

const visitorId = 'fixture-visitor';
const before = 'a'.repeat(40), landed = 'b'.repeat(40);

function fixture(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), 'repo-master-eviction-txn-'));
  const path = join(root, 'catalog.sqlite');
  const gitRoot = join(root, 'git');
  const store = openStore(path, [], { verifiedRuntime: true });
  const worker = openStore(path, [], { verifiedRuntime: true });
  const raw = new DatabaseSync(path);
  raw.exec('PRAGMA foreign_keys=ON');
  t.after(() => {
    raw.close(); worker.close(); store.close();
    rmSync(root, { recursive: true, force: true });
  });
  const now = Date.now() - 120_000;
  store.enqueueImport({ owner: 'fixture', name: 'resident', defaultBranch: 'main', branch: 'main', upstreamId: 101 }, now);
  const identity = store.accessIdentity('fixture', 'resident')!;
  assert.ok(identity?.artifactKey);
  const member = store.addBoundReceipt(visitorId, identity)!;
  assert.ok(member);
  const id = identity.repositoryId;
  // Generated settled import/index metadata and genuine queued view scheduling.
  // It exercises existing lifecycle/storage semantics without a provider call.
  raw.prepare("UPDATE import_jobs SET status='done' WHERE repository_id=? AND kind='import'").run(id);
  store.setRepositoryStatus(id, 'ready');
  store.setGitBytes(id, 100);
  const saveMerge = (number: number) => store.saveMerge(id, {
    number, url: 'https://example.test/pull/' + number, before, landed, basis: 'merge-commit',
    mergedAt: '2026-01-01T00:00:00Z', status: 'ready',
  });
  saveMerge(7);
  store.enqueueIndex(id, 7, now);
  raw.prepare("UPDATE import_jobs SET status='done',index_version=? WHERE repository_id=? AND kind='index'").run(indexerVersion,id);
  assert.equal(store.enqueueViewJobs(id, now), 1);
  const graphKey = 'artifact:' + identity.artifactKey;
  raw.prepare(`INSERT INTO graph_snapshots(repository,commit_sha,indexer_version,coverage,indexed_at,duration_ms,scope)
    VALUES(?,?,?,'{}','2026-01-01T00:00:00Z',0,'[]')`).run(graphKey,before,indexerVersion);
  const gitPath = localRepositoryPath(gitRoot, identity);
  const marker = join(gitPath, 'fixture-marker');
  mkdirSync(dirname(marker), { recursive: true });
  writeFileSync(marker, 'generated data');
  const selected = () => store.memberMerge({ visitorId, member }, 7);
  const graphRows = () => raw.prepare('SELECT count(*) n FROM graph_snapshots WHERE repository=?').get(graphKey)?.n;
  const nominate = () => store.evictionCandidate({ owner: 'fixture', name: 'future' });
  return { root, store, worker, raw, identity, id, gitRoot, marker, member, selected, graphRows, nominate, saveMerge };
}

test('logical Git limit does not delete a nominated artifact whose view is claimed before cleanup', async t => {
  const f = fixture(t);
  const old = f.selected();
  assert.ok(old);
  const firstNomination = f.store.evictionCandidate.bind(f.store);
  const race: { job?: NonNullable<ReturnType<typeof f.worker.claimViewJob>> } = {};
  // A real independent SQLite writer commits the legitimate claim precisely
  // between the first nomination read and the eviction transaction.
  t.mock.method(f.store, 'evictionCandidate', (exclude?: { owner: string; name: string }) => {
    const candidate = firstNomination(exclude);
    assert.equal(candidate?.artifactKey, f.identity.artifactKey);
    const claimed = f.worker.claimViewJob(Date.now(), 60_000);
    assert.ok(claimed && f.worker.ownsCurrentJob(claimed, Date.now()));
    race.job = claimed;
    assert.equal(firstNomination(exclude), undefined, 'a fresh nomination excludes the active view');
    return candidate;
  });
  const github = {
    repository: async (owner: string, name: string) => ({ owner, name, defaultBranch: 'main' }),
    branchExists: async () => true,
  } as unknown as GithubClient;
  const service = createImportService({
    store: f.store, github, importer: { kick() {} }, gitRoot: f.gitRoot, limits: { maxGitBytes: 50 },
  });
  await assert.rejects(service.submit({ url: 'https://github.com/fixture/future' }),
    /repository collection changed during cleanup/i);
  const claimed = race.job;
  assert.ok(claimed && f.worker.ownsCurrentJob(claimed, Date.now()));
  assert.equal(f.store.jobState(claimed.id)?.status, 'running');
  assert.deepEqual(f.selected(), old);
  assert.equal(f.graphRows(), 1);
  assert.equal(readFileSync(f.marker, 'utf8'), 'generated data');
  assert.equal(f.store.accessIdentity('fixture', 'future'), undefined);
});

test('eviction rechecks newly queued protected work before clearing existing data', t => {
  const f = fixture(t);
  f.saveMerge(8);
  const old = f.selected(), nominee = f.nominate();
  assert.ok(old && nominee);
  const job = f.worker.enqueueIndex(f.id, 8, Date.now());
  assert.ok(job.created);
  assert.equal(f.nominate(), undefined);
  assert.equal(f.store.evictRepository(nominee.owner, nominee.name, nominee.artifactKey), false);
  assert.equal(f.worker.jobState(job.jobId)?.status, 'queued');
  assert.deepEqual(f.selected(), old);
  assert.equal(f.graphRows(), 1);
  assert.equal(f.store.accessIdentity(nominee.owner, nominee.name)?.artifactKey, nominee.artifactKey);
});

test('eligible queued or expired views retain the existing logical eviction policy', t => {
  const f = fixture(t);
  // A queued view is intentionally not protected; an expired view claim is
  // also eligible under the existing policy. Do not expand those exclusions.
  const insert = f.raw.prepare(`INSERT INTO import_jobs(repository_id,branch,merge_limit,status,max_attempts,run_after,kind,merge_number)
    VALUES(?,'',0,'queued',3,0,?,7)`);
  insert.run(f.id, 'embed'); insert.run(f.id, 'summary');
  assert.ok(f.nominate());
  const started = Date.now();
  const expired = f.worker.claimViewJob(started, 1_000);
  assert.ok(expired);
  // Equality at the lease boundary is eligible, exactly as before.
  t.mock.method(Date, 'now', () => started + 1_000);
  assert.ok(!f.worker.ownsCurrentJob(expired, Date.now()));
  const nominee = f.nominate();
  assert.ok(nominee);
  assert.equal(f.store.evictRepository(nominee.owner, nominee.name, nominee.artifactKey), true);
  assert.equal(f.store.accessIdentity(nominee.owner, nominee.name), undefined);
  assert.equal(f.graphRows(), 0);
  assert.equal(f.worker.jobState(expired.id), undefined);
  assert.deepEqual(f.store.savedAddresses(visitorId).map(x => x.state), ['reopen-required']);
  // Disk cleanup belongs only to the import-service caller, not the store.
  assert.ok(existsSync(f.marker));
});

test('a failed eligible eviction rolls back all derived and catalogue writes', t => {
  const f = fixture(t), nominee = f.nominate(), old = f.selected();
  assert.ok(nominee && old);
  f.raw.exec("CREATE TRIGGER fixture_refuse_remove BEFORE DELETE ON repositories BEGIN SELECT RAISE(ABORT,'Generated rollback check'); END;");
  assert.throws(() => f.store.evictRepository(nominee.owner, nominee.name, nominee.artifactKey), /Generated rollback check/);
  assert.equal(f.graphRows(), 1);
  assert.deepEqual(f.selected(), old);
  assert.equal(f.store.accessIdentity(nominee.owner, nominee.name)?.artifactKey, nominee.artifactKey);
  assert.equal(f.raw.prepare('PRAGMA foreign_key_check').all().length, 0);
});

test('explicit removal retains its own existing semantics; eviction is a separate operation', t => {
  const f = fixture(t);
  const claimed = f.worker.claimViewJob(Date.now(), 60_000);
  assert.ok(claimed && f.worker.ownsCurrentJob(claimed, Date.now()));
  assert.equal(f.store.evictRepository(f.identity.owner, f.identity.name, f.identity.artifactKey), false);
  // This explicitly removes only the generated fixture, just as the released
  // low-level removal operation did. Not an added eviction-policy exception.
  assert.equal(f.store.removeRepository(f.identity.owner, f.identity.name, f.identity.artifactKey), true);
  assert.equal(f.store.accessIdentity(f.identity.owner, f.identity.name), undefined);
  assert.equal(f.worker.jobState(claimed.id), undefined);
});

test('a stale exact-artifact nomination cannot evict a replacement or clear retired data', t => {
  const f = fixture(t), nominee = f.nominate();
  assert.ok(nominee);
  assert.equal(f.store.evictRepository(nominee.owner, nominee.name, '00000000-0000-4000-8000-000000000001'), false);
  assert.equal(f.graphRows(), 1);
  assert.ok(f.store.retireIdentity(f.id, f.identity.artifactKey));
  f.store.enqueueImport({ owner: nominee.owner, name: nominee.name, defaultBranch: 'main', upstreamId: 202 }, Date.now());
  const replacement = f.store.accessIdentity(nominee.owner, nominee.name);
  assert.ok(replacement && replacement.artifactKey !== nominee.artifactKey);
  assert.equal(f.store.evictRepository(nominee.owner, nominee.name, nominee.artifactKey), false);
  assert.equal(f.store.accessIdentity(nominee.owner, nominee.name)?.artifactKey, replacement.artifactKey);
  assert.equal(f.graphRows(), 1, 'retired data is not deletion authority for a stale nomination');
});
