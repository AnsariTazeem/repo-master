import { deepStrictEqual, ok, strictEqual } from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { createApp } from '../src/server/app.ts';
import { createSemanticSearch } from '../src/server/embeddings/index.ts';
import { openStore } from '../src/server/store/store.ts';
import { newVisitorId, visitorCookieName } from '../src/server/visitors/index.ts';
import { createSourceRepository } from './support/blobless-repo.ts';
import { startFakeModel } from './support/fake-model.ts';

const fixtures = {
  email: 'author@example.invalid',
  token: 'sk-' + 'fixture'.repeat(4),
  phone: '+1 202-555-0146',
  source: 'maintainer@example.invalid',
  tool: 'lookup@example.invalid',
};
const question = `Where is loadRoom used in this change? Contact ${fixtures.email} for Sample Maintainer.`;
const messages = [
  { role: 'user', content: `Previously investigating loadRoom with ${fixtures.token}` },
  { role: 'assistant', content: `We found RoomView. Call ${fixtures.phone}.` },
];
const repository = 'acme/app';
const path = 'src/room.ts';

function checkClean(value: string, boundary: string) {
  for (const [type, marker] of Object.entries(fixtures)) {
    ok(!value.includes(marker), `${boundary} contains the ${type} fixture`);
  }
}

async function setup(t: TestContext, enabled: boolean) {
  const model = await startFakeModel();
  t.after(() => model.close());
  const saved = { SIE_API_KEY: process.env.SIE_API_KEY, SIE_BASE_URL: process.env.SIE_BASE_URL };
  t.after(() => {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
  if (enabled) process.env.SIE_API_KEY = 'local-test-only';
  else delete process.env.SIE_API_KEY;
  process.env.SIE_BASE_URL = model.url;

  // Inspect complete serialized request bodies at the transport, not just mock call arguments.
  const calls: { path: string; body: string }[] = [];
  const localFetch = globalThis.fetch;
  const unexpectedOrigins: string[] = [];
  t.after(() => deepStrictEqual(unexpectedOrigins, [], 'no provider requests may leave the fixture'));
  t.mock.method(globalThis, 'fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    calls.push({ path: decodeURIComponent(url.pathname), body: String(init?.body ?? '') });
    if (url.origin !== model.url) {
      unexpectedOrigins.push(url.origin);
      throw new Error('Only the test transport is allowed');
    }
    if (url.pathname.startsWith('/v1/encode/')) {
      return Response.json({ items: [{ dense: [1], sparse: { indices: [], values: [] } }] });
    }
    return localFetch(input, init);
  });

  const source = createSourceRepository();
  const root = mkdtempSync(join(tmpdir(), 'repo-master-chat-privacy-'));
  t.after(() => { rmSync(root, { recursive: true, force: true }); source.remove(); });
  mkdirSync(join(root, 'acme'));
  symlinkSync(source.dir, join(root, 'acme', 'app.git'));
  const before = source.commit({ [path]: 'export function loadRoom() { return 1; }\n' });
  const landed = source.commit({ [path]: `export function loadRoom() { return 2; /* ${fixtures.source} */ }\n` });
  const catalog = [{ owner: 'acme', name: 'app', defaultBranch: 'main', headRevision: landed, merges: [
    { number: 7, url: 'https://github.com/acme/app/pull/7', before, landed },
  ] }];
  const store = openStore(':memory:', catalog);
  const vectorModel = 'fixture-embedding';
  store.embeddings.putVectors(vectorModel, 'code', [{ hash: 'src', vector: { dense: Float32Array.of(1), sparse: { indices: [], values: [] } } }]);
  store.embeddings.replaceUnits(repository, landed, [{ repository, commit: landed, path, kind: 'chunk', startLine: 1, endLine: 1, hash: 'src' }]);
  store.embeddings.setProgress(repository, landed, vectorModel, { status: 'done', done: 1, total: 1 });
  const app = createApp({
    gitRoot: root, catalog, graph: store.graph, visitors: store,
    semantic: createSemanticSearch(store.embeddings, { model: vectorModel, batchSize: 1 }),
    chat: { call: { baseUrl: model.url, sleep: async () => {} } },
  });
  t.after(async () => { await app.close(); store.close(); });
  const cookie = () => {
    const id = newVisitorId();
    store.add(id, 'acme', 'app');
    return `${visitorCookieName}=${id}`;
  };
  const owner = cookie(), other = cookie();
  const ask = async (stream: boolean) => {
    const response = await app.inject({ method: 'POST', url: '/api/chat', headers: { cookie: owner },
      payload: { repository, merge: 7, question, messages, stream },
    });
    strictEqual(response.statusCode, 200);
    const result = stream
      ? response.body.split('\n\n').filter((line) => line.startsWith('data: ')).map((line) => JSON.parse(line.slice(6))).find((event) => event.type === 'done')
      : response.json();
    ok(result?.log, 'a finished answer has an action log');
    const log = await app.inject({ url: result.log, headers: { cookie: owner } });
    strictEqual(log.statusCode, 200);
    strictEqual((await app.inject({ url: result.log, headers: { cookie: other } })).statusCode, 404);
    strictEqual((await app.inject(result.log)).statusCode, 404);
    checkClean(log.body, 'visitor log');
    ok(log.json().citations.some((c: {path: string; revision: string; startLine: number}) =>
      c.path === path && c.revision === landed && c.startLine === 1), 'source citation remains pinned');
    return result;
  };
  return { model, calls, ask };
}

test('a streamed conversation preserves pinned evidence without sending sensitive question, history or source text to providers', async (t) => {
  const { model, calls, ask } = await setup(t, true);
  const fallback = model.extract;
  model.extract = (name, text) => {
    // The hosted span follows a locally masked email, so offsets must refer to the masked input.
    const at = text.indexOf('Sample Maintainer');
    if (name.includes('pii-redact') && at >= 0) return {
      items: [{ entities: [{ start: at, end: at + 'Sample Maintainer'.length, label: 'person name' }] }],
    };
    return fallback(name, text);
  };
  model.script = [
    { toolCalls: [{ name: 'search_code', arguments: { query: `loadRoom for ${fixtures.tool}` } }] },
    { text: 'loadRoom is in src/room.ts [1].' },
  ];
  strictEqual((await ask(true)).mode, 'model');
  for (const stage of ['pii-redact', 'guard', 'gliclass', '/encode/', '/score/', '/chat/completions']) {
    ok(calls.some((call) => call.path.includes(stage)), `${stage} was exercised`);
  }
  for (const call of calls) checkClean(call.body, call.path);
  strictEqual(model.chats.length, 2);
  const first = model.chats[0].body.messages as { role: string; content: string }[];
  ok(first.some((turn) => turn.role === 'user' && turn.content.includes('Previously investigating loadRoom')));
  ok(first.some((turn) => turn.role === 'assistant' && turn.content.includes('We found RoomView')));
  strictEqual(first.at(-1)?.content, 'Where is loadRoom used in this change? Contact [email] for [person name].');
  ok(model.chats[1].body.messages.some((turn: {role: string}) => turn.role === 'tool'));
});

test('a JSON evidence answer filters the same question before embedding, ranking and logging', async (t) => {
  const { calls, ask } = await setup(t, true);
  await ask(false);
  for (const stage of ['/encode/', '/score/']) ok(calls.some((call) => call.path.includes(stage)), `${stage} was exercised`);
  for (const call of calls) checkClean(call.body, call.path);
});

test('provider failure preserves the evidence fallback without sending sensitive text in retries or logs', async (t) => {
  const { model, calls, ask } = await setup(t, true);
  model.extract = () => undefined;
  model.mode = 'down';
  strictEqual((await ask(true)).mode, 'evidence');
  strictEqual(model.chats.length, 2, 'one completion retry was exercised');
  for (const call of calls) checkClean(call.body, call.path);
});

test('both response formats keep evidence and visitor isolation without making provider calls when disabled', async (t) => {
  const { calls, ask } = await setup(t, false);
  strictEqual((await ask(true)).mode, 'evidence');
  await ask(false);
  deepStrictEqual(calls, []);
});
