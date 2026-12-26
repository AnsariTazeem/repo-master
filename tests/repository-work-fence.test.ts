import test from 'node:test';
import assert from 'node:assert/strict';
import { repositoryDataKey, withRepositoryFence, assertRepositoryFence } from '../src/server/repositories/operation-scope.ts';
import { scopeViewCache, scopeSieCache } from '../src/server/repositories/scoped-data.ts';
import { createMemoryViewCache } from '../src/server/views/cache.ts';
import { callSie } from '../src/server/sie/transport.ts';
import { chatCompletion } from '../src/server/sie/chat.ts';
import { withJobRepositoryFence, handleWorkerAccessError } from '../src/server/jobs/job-fence.ts';
import { openStore, type Store } from '../src/server/store/index.ts';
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
  const job = { ...first, id: 4, token: 'claim', repositoryId: 9, upstreamId: 123 };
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
