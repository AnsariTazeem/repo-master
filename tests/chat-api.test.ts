import { deepStrictEqual, ok, strictEqual } from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, test, type TestContext } from 'node:test';
import { createChatLogs } from '../src/server/chat/index.ts';
import { createApp } from '../src/server/app.ts';
import { openStore } from '../src/server/store/store.ts';
import { newVisitorId, visitorCookieName } from '../src/server/visitors/index.ts';

const util = 'export function loadRoom() {\n  return 1;\n}\n';
const first: Record<string, string> = {
  'lib/util.ts': util,
  'ui/RoomView.tsx': "import { loadRoom } from '../lib/util';\nexport function RoomView() {\n  return loadRoom();\n}\n",
};
const saved = process.env.SIE_API_KEY;
beforeEach(() => delete process.env.SIE_API_KEY);
afterEach(() => {
  if (saved === undefined) delete process.env.SIE_API_KEY;
  else process.env.SIE_API_KEY = saved;
});

function setup(context: TestContext, useCollections = false) {
  const root = mkdtempSync(join(tmpdir(), 'repo-master-chat-api-'));
  context.after(() => rmSync(root, { recursive: true, force: true }));
  const dir = join(root, 'acme', 'app.git');
  mkdirSync(dir, { recursive: true });
  const git = (...args: string[]) =>
    execFileSync('git', ['-c', 'commit.gpgsign=false', '-C', dir, ...args], { encoding: 'utf8', env: { ...process.env, GIT_CONFIG_COUNT: '0' } }).trim();
  git('init', '-q');
  const commit = (files: Record<string, string>) => {
    for (const [path, content] of Object.entries(files)) {
      mkdirSync(dirname(join(dir, path)), { recursive: true });
      writeFileSync(join(dir, path), content);
    }
    git('add', '-A');
    git('commit', '-q', '-m', 'change');
    return git('rev-parse', 'HEAD');
  };
  const before = commit(first);
  const landed = commit({ 'lib/util.ts': util.replace('return 1;', 'return 11;') });
  const catalog = [{ owner: 'acme', name: 'app', defaultBranch: 'main', merges: [{ number: 7, url: 'https://github.com/acme/app/pull/7', before, landed }] }];
  const store = openStore(':memory:', catalog);
  const app = createApp({ gitRoot: root, store, graph: store.graph, visitors: useCollections ? store : undefined });
  context.after(async () => {
    await app.close();
    store.close();
  });
  const chat = (body: object, cookie?: string) =>
    app.inject({
      method: 'POST',
      url: '/api/chat',
      payload: { repository: 'acme/app', merge: 7, question: 'What depends on loadRoom?', ...body },
      headers: cookie ? { cookie } : undefined,
    });
  return { app, chat, before, landed, store };
}

test('answers a merge question with citations and a retrievable action log', async (context) => {
  const { app, chat, landed } = setup(context);
  const reply = await chat({});
  strictEqual(reply.statusCode, 200);
  const body = reply.json();
  deepStrictEqual(body.scope, { repository: 'acme/app', revision: landed, merge: 7 });
  ok(body.citations.some((citation: { symbol: string }) => citation.symbol === 'RoomView'));
  strictEqual(body.log, `/api/chat/${body.id}/log`);

  const log = (await app.inject(body.log)).json();
  strictEqual(log.id, body.id);
  strictEqual(log.question, '[question omitted]');
  deepStrictEqual(log.scope, body.scope);
  strictEqual(log.retrieval.retrieved, body.candidates.retrieved);
  ok(log.retrieval.retrieved >= log.retrieval.ranked && log.retrieval.ranked > 0);
  deepStrictEqual(log.ranker, { requested: 'auto', used: 'baseline', status: 'ok' });
  deepStrictEqual(log.citations, body.citations);
  deepStrictEqual(log.actions.map((action: { step: string }) => action.step), ['impact', 'retrieve', 'rank', 'cite']);
  ok(typeof log.durationMs === 'number' && log.createdAt);
});

test('only the visitor who asked can read an answer log', async (context) => {
  const { app, chat, store } = setup(context, true);
  const addVisitor = () => {
    const id = newVisitorId();
    store.add(id, 'acme', 'app');
    return `${visitorCookieName}=${id}`;
  };
  const owner = addVisitor();
  const other = addVisitor();
  const question = 'Where is loadRoom for private-fixture-project and visitor@example.test?';
  const answer = await chat({ question }, owner);
  strictEqual(answer.statusCode, 200);
  const url = answer.json().log;
  const trace = await app.inject({ url, headers: { cookie: owner } });
  strictEqual(trace.statusCode, 200);
  strictEqual(trace.json().question, '[question omitted]');
  ok(!trace.body.includes('private-fixture-project'));
  ok(!trace.body.includes('visitor@example.test'));
  strictEqual((await app.inject({ url, headers: { cookie: other } })).statusCode, 404);
  strictEqual((await app.inject(url)).statusCode, 404);
});

test('a repository-wide question uses the tracked branch head', async (context) => {
  const { chat, before, store } = setup(context);
  const { repositoryId } = store.enqueueImport({ owner: 'acme', name: 'app', defaultBranch: 'main' }, Date.now());
  store.setBrowsable(repositoryId, before);
  const body = (await chat({ merge: undefined, question: 'Where is loadRoom defined?' })).json();
  strictEqual(body.scope.revision, before);
  strictEqual(body.scope.merge, undefined);
  ok(body.citations.some((citation: { symbol: string }) => citation.symbol === 'loadRoom'));
});

test('rejects bad input and unknown logs', async (context) => {
  const { app, chat } = setup(context);
  strictEqual((await chat({ question: ' ' })).statusCode, 400);
  strictEqual((await chat({ repository: 'acme' })).statusCode, 400);
  strictEqual((await chat({ ranker: 'other' })).statusCode, 400);
  strictEqual((await chat({ path: '../secret' })).statusCode, 400);
  strictEqual((await chat({ repository: 'acme/other' })).statusCode, 404);
  strictEqual((await chat({ merge: 99 })).statusCode, 404);
  strictEqual((await app.inject('/api/chat/unknown/log')).statusCode, 404);
});

test('a question about a bare revision is indexed on first use', async (context) => {
  const { chat, landed } = setup(context);
  const response = await chat({ merge: undefined, revision: landed });
  strictEqual(response.statusCode, 200);
  ok(response.json().citations.length > 0);
});

test('chat rejects a blank question and an unknown ranker', async (context) => {
  const { chat } = setup(context);
  strictEqual((await chat({ question: '  ' })).statusCode, 400);
  strictEqual((await chat({ question: 'x'.repeat(1001) })).statusCode, 400);
  strictEqual((await chat({ ranker: 'other' })).statusCode, 400);
});

test('an action trace records a requested path only when a citation verifies the file', async (context) => {
  const { app, chat } = setup(context);
  const missing = 'private-fixture-name/example.ts';
  const answer = (await chat({ path: missing })).json();
  strictEqual(answer.scope.path, missing);
  const log = (await app.inject(answer.log)).json();
  strictEqual(log.scope.path, undefined);
  ok(!JSON.stringify(log).includes(missing));
  const path = 'lib/util.ts';
  const verified = (await chat({ path })).json();
  const trace = (await app.inject(verified.log)).json();
  strictEqual(trace.scope.path, path);
  deepStrictEqual(trace.citations, verified.citations);
});

test('omitting an unverified selector does not hide independent coverage limits', () => {
  const path = 'private-fixture-name/example.ts';
  const caveat = 'Impact analysis was unavailable, so dependents of this merge are unverified.';
  const log = createChatLogs().record({
    question: 'Where is it?', scope: { repository: 'acme/app', revision: 'fixture', path },
    sentences: [], citations: [], actions: [], candidates: { retrieved: 0, ranked: 0 },
    ranker: { requested: 'baseline', used: 'baseline', status: 'ok' },
    unverified: [caveat, 'No evidence was found in the selected file, and nothing outside that file was searched.'],
  }, 1);
  ok(log.unverified.includes(caveat));
  ok(log.unverified.some((note) => note.includes('the selected file')));
  ok(!JSON.stringify(log).includes(path));
});
