import { deepStrictEqual, ok, strictEqual } from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, test, type TestContext } from 'node:test';
import { createApp, type AppOptions } from '../src/server/app.ts';
import { indexRevision } from '../src/server/indexing/index-revision.ts';
import { openStore } from '../src/server/store/store.ts';

const secret = 'test-secret-value';
const files: Record<string, string> = {
  'src/upload.ts': 'export function uploadFile() {\n  return retryUpload();\n}\nexport function retryUpload() {\n  return 3;\n}\n',
  'src/render.ts': 'export function renderSidebar() {\n  return 1;\n}\n',
};
const saved = process.env.SIE_API_KEY;
beforeEach(() => delete process.env.SIE_API_KEY);
afterEach(() => {
  if (saved === undefined) delete process.env.SIE_API_KEY;
  else process.env.SIE_API_KEY = saved;
});

async function setup(context: TestContext, rerank?: AppOptions['rerank']) {
  const root = mkdtempSync(join(tmpdir(), 'repo-master-retrieve-'));
  context.after(() => rmSync(root, { recursive: true, force: true }));
  const dir = join(root, 'acme', 'app.git');
  mkdirSync(dir, { recursive: true });
  const git = (...args: string[]) =>
    execFileSync('git', ['-c', 'commit.gpgsign=false', '-C', dir, ...args], { encoding: 'utf8', env: { ...process.env, GIT_CONFIG_COUNT: '0' } }).trim();
  git('init', '-q');
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), content);
  }
  git('add', '-A');
  git('commit', '-q', '-m', 'initial');
  const revision = git('rev-parse', 'HEAD');
  const store = openStore(':memory:', []);
  context.after(() => store.close());
  await indexRevision({ graph: store.graph, repositoryPath: dir, repository: 'acme/app', commit: revision });
  const catalog = [{ owner: 'acme', name: 'app', defaultBranch: 'main', merges: [] }];
  const app = createApp({ gitRoot: root, catalog, graph: store.graph, rerank });
  context.after(() => app.close());
  const retrieve = async (body: object) => app.inject({ method: 'POST', url: '/api/retrieve', payload: { repository: 'acme/app', revision, question: 'Where does the upload retry?', ...body } });
  return { revision, retrieve };
}

test('without a key, auto uses the baseline and says so', async (context) => {
  const { retrieve, revision } = await setup(context);
  const reply = await retrieve({});
  strictEqual(reply.statusCode, 200);
  const body = reply.json();
  strictEqual(body.revision, revision);
  deepStrictEqual(body.ranker, { requested: 'auto', used: 'baseline', status: 'ok' });
  ok(body.evidence.length > 0 && body.evidence.length <= 8);
  ok(['uploadFile', 'retryUpload'].includes(body.evidence[0].name));
  strictEqual(body.evidence[0].rank, 1);
  ok(body.evidence[0].text.includes('return'));
});

test('an explicit sie request without a key falls back and reports it as unavailable', async (context) => {
  const { retrieve } = await setup(context);
  const body = (await retrieve({ ranker: 'sie' })).json();
  deepStrictEqual(body.ranker, { requested: 'sie', used: 'baseline', status: 'unavailable', reason: 'SIE_API_KEY is not set' });
  ok(body.evidence.length > 0);
});

test('with a key, auto uses SIE order and the key never reaches the response', async (context) => {
  process.env.SIE_API_KEY = secret;
  let sent: { items: Array<{ id: string }> } | undefined;
  const { retrieve } = await setup(context, {
    fetch: async (_url, init) => {
      sent = JSON.parse(String((init as RequestInit).body));
      const ids = sent!.items.map((item) => item.id).reverse();
      return new Response(JSON.stringify({ scores: ids.map((item_id, rank) => ({ item_id, score: 10 - rank, rank })) }), { status: 200 });
    },
  });
  const reply = await retrieve({});
  const body = reply.json();
  strictEqual(body.ranker.used, 'sie');
  strictEqual(body.ranker.status, 'ok');
  strictEqual(body.ranker.model, 'Qwen/Qwen3-Reranker-0.6B');
  deepStrictEqual(body.evidence.map((item: { id: string }) => item.id), sent!.items.map((item) => item.id).reverse());
  ok(!reply.body.includes(secret));
});

test('a failing SIE call returns the baseline order with an unavailable status and reason', async (context) => {
  process.env.SIE_API_KEY = secret;
  const { retrieve } = await setup(context, { fetch: async () => new Response('', { status: 500 }) });
  const reply = await retrieve({ ranker: 'auto' });
  const body = reply.json();
  deepStrictEqual(body.ranker, { requested: 'auto', used: 'baseline', status: 'unavailable', reason: 'SIE responded with status 500' });
  ok(body.evidence.length > 0);
  ok(!reply.body.includes(secret));
});

test('rejects bad input and reports an unindexed revision', async (context) => {
  const { retrieve } = await setup(context);
  strictEqual((await retrieve({ ranker: 'other' })).statusCode, 400);
  strictEqual((await retrieve({ question: ' ' })).statusCode, 400);
  strictEqual((await retrieve({ repository: 'acme' })).statusCode, 400);
  strictEqual((await retrieve({ repository: 'acme/other' })).statusCode, 404);
  const unindexed = (await retrieve({ revision: 'a'.repeat(40) })).json();
  strictEqual(unindexed.state, 'unavailable');
});

test('revision evidence carries the same fields as merge evidence', async (context) => {
  const { retrieve } = await setup(context);
  const body = (await retrieve({})).json();
  const item = body.evidence[0];
  deepStrictEqual(Object.keys(body.coverage).sort(), ['matched', 'merges', 'notes', 'poolSize']);
  strictEqual(body.baseline, 'exact+bm25+graph');
  strictEqual(item.rank, 1);
  ok(typeof item.score === 'number');
  deepStrictEqual(Object.keys(item.signals).sort(), ['bm25', 'exact', 'graph']);
  strictEqual(item.repository, 'acme/app');
  strictEqual(item.commit, body.revision);
  deepStrictEqual(item.roles, ['symbol']);
});
