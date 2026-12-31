import { deepStrictEqual, doesNotMatch, equal, match, ok } from 'node:assert/strict';
import { afterEach, beforeEach, test } from 'node:test';
import { DatabaseSync, backup } from 'node:sqlite';
import { dirname, join } from 'node:path';
import { createApp } from '../src/server/app.ts';
import { createImporter } from '../src/server/jobs/importer.ts';
import { createRepositoryProofChecker } from '../src/server/jobs/repository-visibility.ts';
import { openStore } from '../src/server/store/store.ts';
import { savedAccessFixture, collection, workspace, access, pull, repositoryUrl, expiredMarker, oldText } from './support/saved-access-fixture.ts';

const savedKey = process.env.SIE_API_KEY;
beforeEach(() => delete process.env.SIE_API_KEY);
afterEach(() => { if (savedKey !== undefined) process.env.SIE_API_KEY = savedKey; else delete process.env.SIE_API_KEY; });

const safe = (text: string) => {
  ok(!text.includes(expiredMarker));
  ok(!text.includes(oldText));
  doesNotMatch(text, /artifactKey|upstreamId|membershipEpoch|@retired|retained:/);
};

test('migrated saved addresses reveal no old content; explicit reimport builds an isolated ordinary workspace', async t => {
  const f = await savedAccessFixture(t);
  const { owner, otherSaved, stranger } = f.visitor;
  const old = f.readRetention();
  equal(old.old?.id, f.oldId);
  equal(old.old?.head_revision, f.oldHead);
  equal(old.oldMerges[0]?.landed, f.oldHead);
  equal(old.memberships.length, 2);
  const saved = await f.request(owner, collection);
  equal(saved.status, 200);
  const savedText = await saved.text();
  safe(savedText);
  const list = JSON.parse(savedText);
  deepStrictEqual(list.repositories, []);
  ok(list.savedAddresses.some((item: { owner: string; name: string; state: string }) =>
    item.owner === 'acme' && item.name === 'widgets' && item.state === 'needs-reimport'));
  ok(!savedText.includes(f.oldHead));
  for (const path of [workspace + '/merges', workspace + '/map?revision=' + f.oldHead,
    workspace + '/source?revision=' + f.oldHead + '&path=' + expiredMarker, workspace + '/merges/3/view']) {
    const hidden = await f.request(owner, path);
    equal(hidden.status, 409, path);
    safe(await hidden.text());
    const unknown = await f.request(stranger, path);
    equal(unknown.status, 404, path);
    safe(await unknown.text());
  }
  equal((await f.request(owner, collection + '/ACME/WIDGETS/merges')).status, 409);
  equal((await f.request(stranger, collection + '/ACME/WIDGETS/merges')).status, 404);
  equal((await f.post(owner, access, {})).status, 409);
  equal((await f.post(stranger, access, {})).status, 404);
  equal(f.anonymous.calls.length, 0, 'passive reads and retired access do not spend proof quota');
  // The old address must not be rebound by a normal open without explicit replacement intent.
  const passive = await f.post(owner, collection, { url: repositoryUrl });
  equal(passive.status, 409);
  const unauthorizedReplacement = await f.post(stranger, collection, { url: repositoryUrl, reimport: true });
  equal(unauthorizedReplacement.status, 409);
  const binding = await f.importFresh();
  ok(binding.repositoryId !== f.oldId);
  ok(binding.artifactKey);
  equal(f.fetches(), 1);
  equal(f.standard.calls.length, 0, 'legacy authenticated transport must not be used');
  ok(f.anonymous.calls.every(item => !new Headers(item.headers).has('authorization')));
  const ready = await f.request(owner, collection);
  equal(ready.status, 200);
  const readyText = await ready.text(); safe(readyText);
  equal(JSON.parse(readyText).repositories[0]?.headRevision, f.head);
  const history = await f.request(owner, workspace + '/merges?limit=10');
  equal(history.status, 200);
  const historyText = await history.text(); safe(historyText);
  equal(JSON.parse(historyText).merges[0]?.number, 7);
  equal(JSON.parse(historyText).merges[0]?.landed, f.head);
  const map = await f.request(owner, workspace + '/map?revision=' + f.head + '&merge=7');
  equal(map.status, 200);
  const mapText = await map.text(); safe(mapText);
  equal(JSON.parse(mapText).revision, f.head);
  equal(JSON.parse(mapText).totalFiles, 2);
  const view = await f.request(owner, pull + '/view');
  equal(view.status, 200);
  const viewText = await view.text(); safe(viewText);
  const parts = JSON.parse(viewText);
  equal(parts.files.state, 'available'); equal(parts.overview.state, 'available'); equal(parts.impact.state, 'available');
  // The computed overview remains useful, and no model summary is represented as complete in the provider-free fixture.
  match(viewText, /src\/value\.ts/);
  ok(parts.summary.state !== 'ready');
  const source = await f.request(owner, workspace + '/source?revision=' + f.head + '&path=src%2Fvalue.ts&start=2&end=2');
  equal(source.status, 200);
  const sourceText = await source.text(); safe(sourceText); match(sourceText, /return 2/);
  const diff = await f.request(owner, pull + '/files?path=src%2Fvalue.ts');
  equal(diff.status, 200);
  const diffBody = await diff.json();
  equal(diffBody.state, 'available');
  deepStrictEqual(diffBody.comparison, { before: f.before, landed: f.head });
  for (const visitor of [otherSaved, stranger]) {
    const excluded = await f.request(visitor, workspace + '/map?revision=' + f.head);
    equal(excluded.status, visitor === otherSaved ? 409 : 404);
    safe(await excluded.text());
  }
  const oldRevision = await f.request(owner, workspace + '/source?revision=' + f.oldHead + '&path=' + expiredMarker);
  const oldRevisionText = await oldRevision.text();
  ok(oldRevision.status >= 400 || !oldRevisionText.includes(oldText));
  const retained = f.readRetention();
  deepStrictEqual(retained.old, old.old);
  deepStrictEqual(retained.oldMerges, old.oldMerges);
  ok(retained.memberships.some(entry => entry.visitor_id === otherSaved), 'another saved visitor is not silently attached');
  ok(retained.oldJob?.status !== 'running');
  // A new visitor can still import a genuinely public repository through the ordinary path,
  // but that explicit action cannot restore another visitor's quarantined membership.
  const normal = await f.post(stranger, collection, { url: repositoryUrl });
  equal(normal.status, 202);
  equal((await f.post(stranger, access, {})).status, 200);
  const normalMap = await f.request(stranger, workspace + '/map?revision=' + f.head);
  equal(normalMap.status, 200); safe(await normalMap.text());
  equal(f.store.importIdentity('acme', 'widgets')?.artifactKey, binding.artifactKey);
  equal((await f.request(otherSaved, workspace + '/merges')).status, 409);
  equal(f.fetches(), 1);
  f.advance();
  equal((await f.post(owner, access, {})).status, 200);
  const beforePassive = f.anonymous.calls.length;
  equal((await f.request(stranger, workspace + '/map?revision=' + f.head)).status, 503,
    'another visitor cannot passively adopt the refreshed shared proof');
  equal(f.anonymous.calls.length, beforePassive);
  equal((await f.post(stranger, access, {})).status, 200);
  equal((await f.request(stranger, workspace + '/map?revision=' + f.head)).status, 200);
});

test('expired proof and an authoritative denial reject stale ETags and previously obtained content handles', async t => {
  const f = await savedAccessFixture(t);
  const { owner, otherSaved, stranger } = f.visitor;
  await f.importFresh();
  const view = await f.request(owner, pull + '/view');
  equal(view.status, 200); const tag = view.headers.get('etag'); ok(tag); await view.arrayBuffer();
  const before = f.anonymous.calls.length;
  const cached = await f.request(owner, pull + '/view', { headers: { 'if-none-match': tag } });
  equal(cached.status, 304);
  equal(f.anonymous.calls.length, before);
  const chat = await f.post(owner, '/api/chat', { repository: 'acme/widgets', merge: 7, question: 'Where is value defined?', ranker: 'baseline' });
  equal(chat.status, 200);
  const log = (await chat.json()).log; ok(log);
  equal((await f.request(owner, log)).status, 200);
  equal((await f.request(stranger, log)).status, 404);
  f.advance();
  const callsAtExpiry = f.anonymous.calls.length;
  for (const route of [pull + '/view', workspace + '/merges', workspace + '/map?revision=' + f.head, log]) {
    const response = await f.request(owner, route, { headers: { 'if-none-match': tag } });
    equal(response.status, 503, route);
    safe(await response.text());
  }
  equal(f.anonymous.calls.length, callsAtExpiry, 'expired GETs must not renew public proof');
  f.serve('unknown');
  const unknown = await f.post(owner, access, {});
  equal(unknown.status, 503);
  match(unknown.headers.get('retry-after') ?? '', /^[1-9]\d*$/);
  safe(await unknown.text());
  const stillOwned = f.store.importIdentity('acme', 'widgets');
  ok(stillOwned && !stillOwned.blocked, 'provider uncertainty is not authority to retire the saved binding');
  f.advance(2);
  f.serve('denied');
  const denied = await f.post(owner, access, {});
  equal(denied.status, 409);
  safe(await denied.text());
  const after = await f.request(owner, pull + '/view', { headers: { 'if-none-match': tag } });
  equal(after.status, 409); safe(await after.text());
  const action = await f.request(owner, log);
  equal(action.status, 409); safe(await action.text());
  equal((await f.request(otherSaved, workspace + '/merges')).status, 409);
  equal((await f.request(stranger, workspace + '/merges')).status, 404);
  ok(f.readRetention().oldMerges.length === 1);
});

test('an in-flight chat cannot emit a late provider event after its ordinary workspace is revoked', async t => {
  process.env.SIE_API_KEY = 'local-fixture-only';
  let start!: () => void, release!: () => void;
  const entered = new Promise<void>(resolve => { start = resolve; });
  const hold = new Promise<void>(resolve => { release = resolve; });
  const providerMarker = 'late-fixture-content';
  const providerFetch: typeof fetch = async input => {
    const url = new URL(String(input));
    equal(url.origin, 'https://model.fixture.invalid');
    if (url.pathname.startsWith('/v1/extract/')) return Response.json({ items: [{ classifications: [{ label: 'safe request', score: .95 }], entities: [] }] });
    if (url.pathname.startsWith('/v1/score/')) return Response.json({ scores: [] });
    equal(url.pathname, '/v1/chat/completions');
    start();
    await hold;
    return new Response('data: ' + JSON.stringify({ choices: [{ delta: { content: providerMarker } }] }) + '\n\ndata: [DONE]\n\n',
      { headers: { 'content-type': 'text/event-stream' } });
  };
  const f = await savedAccessFixture(t, { chat: { call: { baseUrl: 'https://model.fixture.invalid', fetch: providerFetch } } });
  await f.importFresh();
  const pending = f.post(f.visitor.owner, '/api/chat', { repository: 'acme/widgets', merge: 7, question: 'Where is value defined?', ranker: 'baseline', stream: true });
  try {
    await Promise.race([entered, new Promise<never>((_, reject) => setTimeout(() => reject(new Error('The isolated transport never entered')), 10_000).unref())]);
    f.advance(); f.serve('denied');
    equal((await f.post(f.visitor.owner, access, {})).status, 409);
  } finally { release(); }
  const response = await pending;
  const body = await response.text().catch(() => '');
  safe(body);
  ok(!body.includes(providerMarker), 'a revoked stream must not publish a late provider delta');
  ok(!body.includes('"type":"done"'), 'a revoked stream must not publish a finished action-log handle');
});


test('a map computed before revocation is rejected at the final ordinary HTTP response boundary', async t => {
  let start!: () => void, release!: () => void;
  const entered = new Promise<void>(resolve => { start = resolve; });
  const hold = new Promise<void>(resolve => { release = resolve; });
  const f = await savedAccessFixture(t, { beforeListen(app) {
    app.addHook('preSerialization', async (request, _reply, payload) => {
      if (request.headers['x-fixture-hold'] === 'map' && request.url.startsWith(workspace + '/map')) {
        start(); await hold;
      }
      return payload;
    });
  } });
  await f.importFresh();
  const pending = f.request(f.visitor.owner, workspace + '/map?revision=' + f.head, { headers: { 'x-fixture-hold': 'map' } });
  try {
    await Promise.race([entered, new Promise<never>((_, reject) => setTimeout(() => reject(new Error('Map never reached serialization')), 10_000).unref())]);
    f.advance(); f.serve('denied');
    equal((await f.post(f.visitor.owner, access, {})).status, 409);
  } finally { release(); }
  const response = await pending;
  equal(response.status, 409);
  const body = await response.text(); safe(body); ok(!body.includes('src/value.ts'));
  equal(response.headers.get('etag'), null);
});


test('a restored database cannot lend old proof to normal reads or queued workers', async t => {
  const f = await savedAccessFixture(t);
  await f.importFresh();
  // Queue real normal importer work through a second PR on the tracked branch,
  // not through retargeting the shared workspace or an unscoped store write.
  const queued = await f.post(f.visitor.owner, collection, { url: repositoryUrl, pullNumber: 8 });
  equal(queued.status, 202);
  const restore = join(dirname(f.path), 'saved-copy.sqlite');
  const raw = new DatabaseSync(f.path, { readOnly: true });
  try { await backup(raw, restore); } finally { raw.close(); }
  f.advance(); f.serve('denied');
  equal((await f.post(f.visitor.owner, access, {})).status, 409);
  const restored = openStore(restore, [], { verifiedRuntime: true });
  const checker = createRepositoryProofChecker({ store: restored, github: f.publicGithub, now: f.now, monotonicNow: f.tick });
  const app = createApp({ store: restored, visitors: restored, gitRoot: f.gitRoot, graph: restored.graph, repositoryAccess: { store: restored, checker } });
  t.after(async () => { await app.close(); restored.close(); });
  const origin = await app.listen({ host: '127.0.0.1', port: 0 });
  const request = (url: string) => fetch(origin + url, { headers: { cookie: f.originCookie(f.visitor.owner) }, signal: AbortSignal.timeout(15_000) });
  const beforeCount = f.anonymous.calls.length;
  const stale = await request(pull + '/view');
  equal(stale.status, 503); safe(await stale.text());
  equal(f.anonymous.calls.length, beforeCount);
  let cloned = false;
  const worker = createImporter({ store: restored, github: f.github, publicGithub: f.publicGithub, proof: checker, gitRoot: f.gitRoot, now: f.now,
    remoteUrl: () => { cloned = true; return f.sourceRemote; } });
  ok(await worker.runOnce(), 'restored queue must be claimed and fenced');
  equal(cloned, false, 'restored stale queue must not fetch Git or publish new data');
  const denied = await request(workspace + '/merges'); equal(denied.status, 409); safe(await denied.text());
  equal(f.standard.calls.length, 0);
});
