import { DatabaseSync } from 'node:sqlite';
import { createSieCache, sieBudgetMigration } from '../src/server/sie/budget.ts';
import { createEmbeddingStore, embeddingMigration } from '../src/server/embeddings/store.ts';
import test from 'node:test';
import assert from 'node:assert/strict';
import { repositoryDataKey, withRepositoryFence, assertRepositoryFence, scopedContentKey, enableRepositoryFences } from '../src/server/access/index.ts';
import { scopeViewCache, scopeSieCache, scopeEmbeddingStore } from '../src/server/store/scoped-data.ts';
import { createMemoryViewCache } from '../src/server/views/cache.ts';
import { callSie } from '../src/server/sie/transport.ts';
import { runGit } from '../src/server/git/run-git.ts';
import { chatCompletion } from '../src/server/sie/chat.ts';
import { withJobRepositoryFence, handleWorkerAccessError } from '../src/server/jobs/job-fence.ts';
import { openStore, type ImportJob, type Store } from '../src/server/store/index.ts';
import type { RepositoryProofChecker } from '../src/server/jobs/repository-visibility.ts';

const address = { owner: 'owner', name: 'repo' };
const first = { ...address, artifactKey: '11111111-1111-4111-8111-111111111111' };
const second = { ...address, artifactKey: '22222222-2222-4222-8222-222222222222' };
const visible = 'owner/repo';
const denied = () => new Error('Original authorization lost');
function fence(repository: typeof first, live = () => true) {
  return { repository: visible, dataKey: repositoryDataKey(repository), assert() { if (!live()) throw denied(); } };
}
const key = { repository: visible, merge: 1, before: 'before', landed: 'landed' };

test('same slug, different artifact never joins cached data or global content cache', async () => {
  const view = scopeViewCache(createMemoryViewCache());
  const entries = new Map<string, string>();
  const sie = scopeSieCache({ get: k => entries.get(k), set: (k,v) => { entries.set(k,v); } });
  view.put(key, 'retained legacy');
  sie.set('same', 'retained legacy');
  await Promise.all([
    withRepositoryFence(fence(first), async () => {
      view.put(key, 'first');
      sie.set('same', 'first');
      await new Promise<void>(r => setImmediate(r));
      assert.equal(view.get(key), 'first');
      assert.equal(sie.get('same'), 'first');
    }),
    withRepositoryFence(fence(second), async () => {
      assert.equal(view.get(key), undefined);
      assert.equal(sie.get('same'), undefined);
      view.put(key, 'second');
      sie.set('same', 'second');
      await new Promise<void>(r => setImmediate(r));
      assert.equal(view.get(key), 'second');
      assert.equal(sie.get('same'), 'second');
    }),
  ]);
  assert.equal(view.get(key), 'retained legacy');
  assert.equal(sie.get('same'), 'retained legacy');
});

test('publication rechecks after acquiring write lock', () => {
  let valid = true;
  const raw = createMemoryViewCache();
  const guarded = scopeViewCache(raw, function atomic<T>(work:()=>T): T {
    valid = false;
    return work();
  });
  assert.throws(() => withRepositoryFence(fence(first, () => valid), () => guarded.put(key, 'stale')), /authorization lost/);
  assert.equal(raw.get({ ...key, repository: repositoryDataKey(first) }), undefined);
});

test('revoked while awaiting fake hosted response cannot return the reply or retry', async () => {
  process.env.SIE_API_KEY = 'fixture-only';
  let valid = true;
  let calls = 0;
  await assert.rejects(withRepositoryFence(fence(first, () => valid), () =>
    callSie('score', 'fixture', { items: [] }, { fetch: async () => {
      calls++;
      valid = false;
      return new Response(JSON.stringify({ privateFixture: true }), { status: 200 });
    } })), /authorization lost/);
  assert.equal(calls, 1);
  valid = true;
  calls = 0;
  await assert.rejects(withRepositoryFence(fence(first, () => valid), () =>
    callSie('score', 'fixture', { items: [] }, { fetch: async () => {
      calls++;
      return new Response('', { status: 429, headers: { 'retry-after': '0' } });
    }, sleep: async () => { valid = false; } })), /authorization lost/);
  assert.equal(calls, 1);
});

test('stream cannot emit later chunk or return content after original permission is revoked', async () => {
  process.env.SIE_API_KEY = 'fixture-only';
  let valid = true;
  let seen = '';
  const chunk = (content: string) => 'data: ' + JSON.stringify({ choices: [{ delta: { content } }] }) + '\n\n';
  const wire = chunk('before') + chunk('after') + 'data: [DONE]\n\n';
  await assert.rejects(withRepositoryFence(fence(first, () => valid), () =>
    chatCompletion({ messages: [{ role: 'user', content: 'fixture' }], onText(text) { seen += text; valid = false; } },
      { fetch: async () => new Response(wire, { headers: { 'content-type': 'text/event-stream' } }) })), /authorization lost/);
  assert.equal(seen, 'before');
});

test('job cannot borrow a renewed or replaced grant; unknown result pauses only its current lease', async () => {
  const job: ImportJob = { ...first, id: 4, token: 'claim', repositoryId: 9, upstreamId: 123,
    kind: 'import', claimedAt: 1, trackedBranch: 'main', branch: 'main', limit: 10, mode: 'refresh', attempt: 1, maxAttempts: 3 };
  let owns = true;
  let valid = true;
  let released = 0;
  const store = {
    ownsCurrentJob: () => owns,
    releaseJob: () => { released++; return true; },
  } as unknown as Store;
  const proof = {
    acquire: async () => ({ state: 'verified' }),
    isCurrent: () => valid,
    deadline: () => new AbortController().signal,
  } as unknown as RepositoryProofChecker;
  await assert.rejects(withJobRepositoryFence(store, proof, job, () => 1, async () => {
    await Promise.resolve();
    valid = false;
    assertRepositoryFence();
  }), (error: unknown) => handleWorkerAccessError(error, store, proof, job, () => 1));
  assert.equal(released, 1);
  valid = true;
  await assert.rejects(withJobRepositoryFence(store, proof, job, () => 1, async () => {
    owns = false;
    assertRepositoryFence();
  }), (error: unknown) => handleWorkerAccessError(error, store, proof, job, () => 1));
  assert.equal(released, 1);
});

test('explicit embedding eviction never sweeps retained artifact or unrelated old orphan vectors', () => {
  const store = openStore(':memory:', []);
  try {
    const raw = store.embeddings;
    const vector = { dense: new Float32Array([1]), sparse: { indices: [0], values: [1] } };
    raw.putVectors('fixture', 'code', ['shared', 'active-only', 'retained-orphan'].map(hash => ({ hash, vector })));
    const unit = (repository: string, path: string, hash: string) => ({ repository, commit: 'pin', path, startLine: 1, endLine: 1, kind: 'chunk' as const, hash });
    raw.replaceUnits('artifact:retired', 'pin', [unit('artifact:retired', 'old.ts', 'shared')]);
    raw.replaceUnits('artifact:active', 'pin', [unit('artifact:active', 'new.ts', 'shared'), unit('artifact:active', 'extra.ts', 'active-only')]);
    raw.removeRepository('artifact:active');
    assert.deepEqual([...raw.getVectors('fixture', ['shared', 'active-only', 'retained-orphan']).keys()].sort(), ['retained-orphan', 'shared']);
    assert.equal(raw.loadUnits('artifact:retired', ['pin'], 'fixture').length, 1);
  } finally { store.close(); }
});

test('persisted strict adapters reject unscoped reads/writes; no bare legacy lookup or prefix in outward results', () => {
  const rawView = createMemoryViewCache();
  rawView.put(key, 'retained legacy');
  const strictView = scopeViewCache(rawView, undefined, true);
  assert.throws(() => strictView.get(key), /verified access/);
  assert.throws(() => strictView.put(key, 'unscoped'), /verified access/);
  const values = new Map<string,string>([['same','retained legacy']]);
  const strictSie = scopeSieCache({ get: k => values.get(k), set: (k,v) => { values.set(k,v); } }, undefined, true);
  assert.throws(() => strictSie.get('same'), /verified access/);
  withRepositoryFence(fence(first), () => {
    assert.equal(strictView.get(key), undefined);
    assert.equal(strictSie.get('same'), undefined);
    strictView.put(key,'fresh');
    strictSie.set('same','fresh');
    assert.equal(strictView.get(key),'fresh');
    assert.equal(strictSie.get('same'),'fresh');
    assert.match(scopedContentKey('same'), /^artifact:11111111-1111-4111-8111-111111111111:[a-f0-9]{64}$/);
  });
  assert.equal(rawView.get(key), 'retained legacy');
  assert.equal(values.get('same'), 'retained legacy');

  const db = new DatabaseSync(':memory:');
  try {
    db.exec(embeddingMigration);
    const raw = createEmbeddingStore(db);
    const strict = scopeEmbeddingStore(raw, undefined, true);
    assert.throws(() => strict.loadUnits(visible,['pin'],'fixture'), /verified access/);
    const vector = { dense: new Float32Array([1]), sparse: { indices: [0], values: [1] } };
    withRepositoryFence(fence(first), () => {
      strict.putVectors('fixture','code',[{ hash: 'raw-hash', vector }]);
      strict.replaceUnits(visible,'pin',[{ repository:visible,commit:'pin',path:'a.ts',startLine:1,endLine:1,kind:'chunk',hash:'raw-hash' }]);
      const [unit] = strict.loadUnits(visible,['pin'],'fixture');
      assert.equal(unit.repository,visible);
      assert.match(unit.hash,/^[a-f0-9]{64}$/);
      assert.equal(unit.hash.includes(first.artifactKey),false);
      assert.equal(raw.getVectors('fixture',[scopedContentKey('raw-hash')]).size,1);
    });
  } finally { db.close(); }
});

test('scoped expiry pruning preserves physically retained legacy and other artifact cache entries', () => {
  const db = new DatabaseSync(':memory:');
  try {
    db.exec(sieBudgetMigration);
    let now = 0;
    const raw = createSieCache(db,{now:()=>now});
    const strict = scopeSieCache(raw,undefined,true);
    raw.set('retained-legacy','old');
    let expiredFirst = '', expiredSecond = '';
    withRepositoryFence(fence(first), () => { expiredFirst=scopedContentKey('expired'); strict.set('expired','old first'); });
    withRepositoryFence(fence(second), () => { expiredSecond=scopedContentKey('expired'); strict.set('expired','old second'); });
    now = 8*86_400_000;
    withRepositoryFence(fence(first), () => { for(let i=0;i<197;i++) strict.set('new-'+i,'fresh'); });
    assert.equal(raw.get(expiredFirst),undefined);
    assert.equal(raw.get(expiredSecond),'old second');
    assert.equal(raw.get('retained-legacy'),'old');
  } finally { db.close(); }
});

test('query vector cap prunes only the current artifact and never retained old hashes', () => {
  const db = new DatabaseSync(':memory:');
  try {
    db.exec(embeddingMigration);
    const raw = createEmbeddingStore(db);
    const strict = scopeEmbeddingStore(raw,undefined,true);
    const vector={dense:new Float32Array([1]),sparse:{indices:[0],values:[1]}};
    raw.putVectors('fixture','query',[{hash:'old-query',vector}],1);
    let secondKey='';
    withRepositoryFence(fence(second),()=>{secondKey=scopedContentKey('old');strict.putVectors('fixture','query',[{hash:'old',vector}],1);});
    const entries=Array.from({length:2001},(_,i)=>({hash:'query-'+i,vector}));
    withRepositoryFence(fence(first),()=>{
      strict.putVectors('fixture','query',entries,2);
      assert.equal(strict.getVectors('fixture',entries.map(entry=>entry.hash)).size,2000);
    });
    assert.equal(raw.getVectors('fixture',['old-query',secondKey]).size,2);
  } finally { db.close(); }
});

test('worker pending uses the verifier measured retry window without burning attempts or starting work', async () => {
  const job: ImportJob = { ...first, id: 4, token: 'claim', repositoryId: 9, upstreamId: 123,
    kind: 'import', claimedAt: 1_000, trackedBranch: 'main', branch: 'main', limit: 10, mode: 'refresh', attempt: 1, maxAttempts: 3 };
  let releasedAt=0;
  const store={ownsCurrentJob:()=>true,releaseJob:(_job:unknown,when:number)=>{releasedAt=when;return true;}} as unknown as Store;
  const proof={acquire:async()=>({state:'unavailable',retryAfterSeconds:173})} as unknown as RepositoryProofChecker;
  let ran=false;
  const now=()=>1_000;
  await assert.rejects(withJobRepositoryFence(store,proof,job,now,async()=>{ran=true;}),error=>handleWorkerAccessError(error,store,proof,job,now));
  assert.equal(ran,false);
  assert.equal(releasedAt,174_000);
});

test('installed runtime denies unscoped Git and hosted dispatch even through direct helper', async () => {
  enableRepositoryFences('/tmp/fixture-git-root');
  process.env.SIE_API_KEY='fixture-only';
  let sent=0;
  await assert.rejects(callSie('score','fixture',{items:[]},{fetch:async()=>{sent++;return new Response('{}');}}),/verified access/);
  await assert.rejects(chatCompletion({messages:[{role:'user',content:'fixture'}]},{fetch:async()=>{sent++;return new Response('{}');}}),/verified access/);
  await assert.rejects(runGit('/tmp/fixture-git-root/owner/repo.git',['rev-parse','HEAD']),/verified access/);
  assert.equal(sent,0);
});
