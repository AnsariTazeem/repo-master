import { deepStrictEqual, equal, match, ok } from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { enableRepositoryFences } from '../src/server/access/index.ts';
import { assertStorageCapacity, createStorageCapacity, enableStorageCapacity } from '../src/server/capacity/index.ts';
import { openStore } from '../src/server/store/store.ts';
import { savedAccessFixture, collection, workspace, access, pull, repositoryUrl, expiredMarker } from './support/saved-access-fixture.ts';

const GiB = 1024 ** 3;
const identity = { hostId: 'a'.repeat(64), bootId: '11111111-1111-4111-8111-111111111111' };

/** Ordinary application entrypoints and workers share durable disk reservations
 * across SQLite connections, without evicting retained data to make room. */
test('storage pressure pauses explicit imports and jobs while authorized cached reads remain usable', { timeout: 90_000 }, async t => {
  const priorKey = process.env.SIE_API_KEY;
  process.env.SIE_API_KEY = 'local-capacity-fixture';
  t.after(() => { if (priorKey === undefined) delete process.env.SIE_API_KEY; else process.env.SIE_API_KEY = priorKey; });
  let providerCalls = 0;
  const fakeProvider: typeof fetch = async () => {
    providerCalls++;
    return Response.json({ items: [] });
  };
  const f = await savedAccessFixture(t, { chat: { call: { baseUrl: 'https://model.fixture.invalid', fetch: fakeProvider } } });
  enableRepositoryFences(f.gitRoot);
  const other = openStore(f.path, [], { verifiedRuntime: true });
  const reader = new DatabaseSync(f.path, { readOnly: true });
  const oldPath = join(f.gitRoot, 'acme', 'widgets.git', expiredMarker);
  const oldText = readFileSync(oldPath, 'utf8');
  const original = f.readRetention();
  const owner = f.visitor.owner;
  let freeBytes = BigInt(64 * GiB);
  let dropAfterClaim = false;
  let claimedRepositoryId: number | undefined;
  const running = reader.prepare("SELECT 1 FROM import_jobs WHERE repository_id=? AND kind='import' AND status='running' LIMIT 1");
  const probe = () => ({
    device: 'dev:fixture',
    totalBytes: BigInt(64 * GiB),
    freeBytes: dropAfterClaim && claimedRepositoryId !== undefined && running.get(claimedRepositoryId) ? BigInt(12 * GiB) : freeBytes,
    totalInodes: 1_000_000n, freeInodes: 900_000n,
  });
  const settings = { databasePath: f.path, gitRoot: f.gitRoot, probe, identity };
  const first = createStorageCapacity({ ...settings, store: f.store });
  const reset = enableStorageCapacity({ ...settings, store: other });
  const jobs = (repositoryId: number) => reader.prepare(
    "SELECT id, status, attempts, run_after, attempt_token FROM import_jobs WHERE repository_id=? AND kind='import' ORDER BY id",
  ).all(repositoryId);
  const newcomers = () => Number(reader.prepare('SELECT count(*) AS n FROM import_jobs WHERE repository_id<>?').get(f.oldId)?.n);
  const assertStorageReply = async (response: Response) => {
    equal(response.status, 507, await response.clone().text());
    match(response.headers.get('retry-after') ?? '', /^[1-9]\d*$/);
    const body = await response.text();
    match(body, /storage|disk|space/i);
    ok(!/github api rate limit/i.test(body));
    ok(!body.includes(f.path) && !body.includes(f.gitRoot) && !body.includes('dev:fixture'));
  };
  let release!: () => void;
  const hold = new Promise<void>(resolve => { release = resolve; });
  let entered!: () => void;
  const ready = new Promise<void>(resolve => { entered = resolve; });
  let held: Promise<unknown> | undefined;
  try {
    // This free-space reading is sufficient on its own. A durable outstanding
    // reservation on the other connection is what makes the request unsafe.
    freeBytes = BigInt(24 * GiB);
    assertStorageCapacity('git', 4 * GiB, 1024);
    freeBytes = BigInt(64 * GiB);
    held = first.withStorageReservation('git', 32 * GiB, 1024, async lease => {
      lease.check();
      entered();
      await hold;
      lease.check();
    });
    await Promise.race([ready, held.then(() => { throw new Error('Reservation ended before the request'); })]);
    freeBytes = BigInt(24 * GiB);
    const initialJobs = newcomers();
    await assertStorageReply(await f.post(owner, collection, { url: repositoryUrl, reimport: true }));
    equal(f.store.importIdentity('acme', 'widgets'), undefined, 'low capacity did not enroll a replacement');
    equal(newcomers(), initialJobs, 'no job was created under an outstanding reservation');
    equal(f.fetches(), 0);
    equal(providerCalls, 0);
    deepStrictEqual(f.readRetention(), original);
    equal(readFileSync(oldPath, 'utf8'), oldText);

    freeBytes = BigInt(64 * GiB);
    release();
    await held;
    held = undefined;
    // The very same free reading is now adequate after the first connection releases.
    freeBytes = BigInt(24 * GiB);
    const accepted = await f.post(owner, collection, { url: repositoryUrl, reimport: true });
    equal(accepted.status, 202, await accepted.clone().text());
    const bound = f.store.importIdentity('acme', 'widgets');
    ok(bound && !bound.blocked);
    claimedRepositoryId = bound.repositoryId;
    const queued = jobs(bound.repositoryId);
    equal(queued.length, 1);
    equal(queued[0].status, 'queued');
    equal(queued[0].attempts, 0);

    // Before-claim pressure cannot consume attempts or touch the queue.
    freeBytes = 1n;
    const checksBefore = f.anonymous.calls.length;
    equal(await f.worker.runOnce(), false);
    deepStrictEqual(jobs(bound.repositoryId), queued);
    equal(f.anonymous.calls.length, checksBefore, 'preclaim storage pressure spends no verification quota');
    equal(f.fetches(), 0);

    // Pressure discovered after claim must release the exact lease, restore its
    // attempt budget, and defer, without contacting the Git remote or publishing.
    freeBytes = BigInt(24 * GiB);
    dropAfterClaim = true;
    equal(await f.worker.runOnce(), true);
    dropAfterClaim = false;
    const deferred = jobs(bound.repositoryId);
    equal(deferred[0].status, 'queued');
    equal(deferred[0].attempts, queued[0].attempts);
    equal(deferred[0].attempt_token, null);
    ok(Number(deferred[0].run_after) > Number(queued[0].run_after));
    equal(f.fetches(), 0, 'postclaim storage admission happens before remote resolution');
    equal(providerCalls, 0);
    ok(!f.store.repositories().find(repo => repo.owner === 'acme' && repo.name === 'widgets')?.headRevision);

    // Recovery reuses the same verified artifact and the same queued job.
    f.advance(120_000);
    freeBytes = BigInt(24 * GiB);
    equal(await f.worker.runOnce(), true);
    equal(f.fetches(), 1);
    equal(f.store.importIdentity('acme', 'widgets')?.artifactKey, bound.artifactKey);
    equal((await f.post(owner, access, {})).status, 200);
    const mapUrl = workspace + '/map?revision=' + f.head;
    const sourceUrl = workspace + '/source?revision=' + f.head + '&path=src%2Fvalue.ts&start=2&end=2';
    const warmedMap = await f.request(owner, mapUrl);
    equal(warmedMap.status, 200); await warmedMap.arrayBuffer();
    const warmedSource = await f.request(owner, sourceUrl);
    equal(warmedSource.status, 200); await warmedSource.arrayBuffer();
    const warmedView = await f.request(owner, pull + '/view');
    equal(warmedView.status, 200);
    const warmedParts = await warmedView.json();
    equal(warmedParts.overview.state, 'available');

    // Low reserve must not revoke proof, evict retained data, or disable already
    // materialized and cached content.
    freeBytes = 1n;
    const map = await f.request(owner, mapUrl);
    equal(map.status, 200);
    equal((await map.json()).revision, f.head);
    const source = await f.request(owner, sourceUrl);
    equal(source.status, 200); match(await source.text(), /return 2/);
    const view = await f.request(owner, pull + '/view');
    equal(view.status, 200);
    equal((await view.json()).overview.state, 'available');
    equal((await f.post(owner, access, {})).status, 200);
    const chat = await f.post(owner, '/api/chat', { repository: 'acme/widgets', merge: 7, question: 'Where is value defined?', ranker: 'baseline', stream: true });
    ok([200, 507].includes(chat.status));
    const chatBody = await chat.text().catch(() => '');
    ok(!chatBody.includes(f.path) && !chatBody.includes(f.gitRoot));
    equal(providerCalls, 0, 'low capacity cannot dispatch an uncached hosted operation');
    equal(f.standard.calls.length, 0);
    equal((await f.request(f.visitor.otherSaved, workspace + '/merges')).status, 409);
    const preserved = f.readRetention();
    deepStrictEqual(preserved.old, original.old);
    deepStrictEqual(preserved.oldMerges, original.oldMerges);
    ok(preserved.memberships.some(row => row.visitor_id === f.visitor.otherSaved));
    equal(readFileSync(oldPath, 'utf8'), oldText);
  } finally {
    dropAfterClaim = false;
    freeBytes = BigInt(64 * GiB);
    release();
    await held?.catch(() => undefined);
    reset();
    reader.close();
    other.close();
  }
});
