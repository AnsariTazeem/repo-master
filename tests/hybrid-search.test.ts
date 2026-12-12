import { deepStrictEqual, ok, strictEqual } from 'node:assert/strict';
import { join } from 'node:path';
import { afterEach, beforeEach, test, type TestContext } from 'node:test';
import { createApp } from '../src/server/app.ts';
import { createSemanticService } from '../src/server/embeddings/index.ts';
import { indexRevision } from '../src/server/indexing/index.ts';
import { itemsCoveredBy, reciprocalRankFusion } from '../src/server/retrieval/index.ts';
import type { RetrievalResult } from '../src/server/retrieval/retrieve.ts';
import { openStore } from '../src/server/store/store.ts';
import { startFakeSie, type FakeSie } from './support/fake-sie.ts';
import { createMergeRepo } from './support/merge-repo.ts';

const concepts = { login: 'auth', authenticate: 'auth', credentials: 'auth', bill: 'pay', charge: 'pay', customer: 'pay', invoice: 'pay' };
let sie: FakeSie;
const saved = process.env.SIE_API_KEY;
beforeEach(async () => {
  process.env.SIE_API_KEY = 'test-key';
  sie = await startFakeSie(concepts);
});
afterEach(async () => {
  if (saved === undefined) delete process.env.SIE_API_KEY;
  else process.env.SIE_API_KEY = saved;
  await sie.close();
});

test('fuses ranked lists so ids that several lists rank well come first', () => {
  deepStrictEqual(reciprocalRankFusion([['a', 'b', 'c'], ['c', 'b', 'd'], ['b', 'e']]), ['b', 'c', 'a', 'e', 'd']);
  deepStrictEqual(reciprocalRankFusion([]), []);
  deepStrictEqual(reciprocalRankFusion([['x', 'y'], []]), ['x', 'y']);
});

test('fusion ties go to the earlier list, then to the id, and repeats in a list count once', () => {
  deepStrictEqual(reciprocalRankFusion([['m'], ['k']]), ['m', 'k']);
  deepStrictEqual(reciprocalRankFusion([['b', 'a'], ['a', 'b']]), ['b', 'a']);
  deepStrictEqual(reciprocalRankFusion([['a', 'a', 'a'], ['b']]), ['a', 'b']);
  deepStrictEqual(reciprocalRankFusion([['p', 'q']]), reciprocalRankFusion([['p', 'q']]));
});

test('maps units to the items they cover in the same file and revision only', () => {
  const unit = (commit: string, path: string, startLine: number, endLine: number) => ({ repository: 'r', commit, path, startLine, endLine, kind: 'chunk' as const, hash: 'h' });
  const items = [
    { id: 'inside', commit: 'c1', path: 'a.ts', startLine: 5, endLine: 8 },
    { id: 'half', commit: 'c1', path: 'a.ts', startLine: 9, endLine: 12 },
    { id: 'outside', commit: 'c1', path: 'a.ts', startLine: 30, endLine: 35 },
    { id: 'other-file', commit: 'c1', path: 'b.ts', startLine: 5, endLine: 8 },
    { id: 'other-revision', commit: 'c2', path: 'a.ts', startLine: 5, endLine: 8 },
  ];
  deepStrictEqual(itemsCoveredBy([unit('c1', 'a.ts', 1, 10)], items), ['inside', 'half']);
  deepStrictEqual(itemsCoveredBy([unit('c1', 'a.ts', 1, 8)], items), ['inside']);
  deepStrictEqual(itemsCoveredBy([unit('c1', 'a.ts', 1, 8), unit('c1', 'a.ts', 1, 10)], items), ['inside', 'half']);
});

const filler = (count: number) =>
  Object.fromEntries(Array.from({ length: count }, (_, index) => [`src/a${String(index).padStart(2, '0')}.ts`, `export function task${index}() {\n  return ${index};\n}\n`]));
const auth = 'export function authenticate(user: string) {\n  return user.length > 0;\n}\n';
const files = { ...filler(12), 'src/zz-auth.ts': auth };

async function revisionSetup(context: TestContext, ...revisions: Array<Record<string, string>>) {
  const repo = createMergeRepo(context, ...revisions);
  const store = openStore(':memory:', []);
  context.after(() => store.close());
  const repositoryPath = join(repo.root, 'acme', 'app.git');
  for (const commit of repo.commits) await indexRevision({ graph: store.graph, repositoryPath, repository: 'acme/app', commit });
  const semantic = createSemanticService({
    embeddings: store.embeddings,
    graph: store.graph,
    settings: { model: 'BAAI/bge-m3', batchSize: 16, baseUrl: sie.url, sleep: async () => {} },
    chunkCap: 500,
  });
  const app = createApp({ gitRoot: repo.root, catalog: [{ owner: 'acme', name: 'app', defaultBranch: 'main', merges: [] }], graph: store.graph, semantic: semantic.search, rerank: { baseUrl: sie.url, sleep: async () => {} } });
  context.after(() => void app.close());
  const embed = (commit: string) => semantic.embed({ repository: 'acme/app', repositoryPath, commit });
  const retrieve = async (revision: string, question: string, ranker?: string) =>
    (await app.inject({ method: 'POST', url: '/api/retrieve', payload: { repository: 'acme/app', revision, question, ranker } })).json() as Extract<RetrievalResult, { state: 'available' }>;
  return { repo, store, embed, retrieve, app };
}

test('finds code whose words differ from the question once embeddings are ready', async (context) => {
  const { repo, embed, retrieve } = await revisionSetup(context, files);
  const revision = repo.commits[0];
  const before = await retrieve(revision, 'where do we handle login credentials');
  ok(!before.evidence.some((item) => item.name === 'authenticate'), 'lexical search alone misses it');
  strictEqual(before.search.mode, 'lexical');
  strictEqual(before.search.reason, 'Embeddings are not ready for this revision');

  await embed(revision);
  const after = await retrieve(revision, 'where do we handle login credentials');
  strictEqual(after.search.mode, 'hybrid');
  strictEqual(after.search.model, 'BAAI/bge-m3');
  strictEqual(after.evidence[0].name, 'authenticate');
  strictEqual(after.evidence[0].commit, revision);
  strictEqual(after.ranker.used, 'sie');
});

test('the baseline ranker never calls SIE and stays lexical', async (context) => {
  const { repo, embed, retrieve } = await revisionSetup(context, files);
  await embed(repo.commits[0]);
  const calls = sie.calls.length;
  const result = await retrieve(repo.commits[0], 'where do we handle login credentials', 'baseline');
  strictEqual(result.search.mode, 'lexical');
  strictEqual(sie.calls.length, calls);
});

test('falls back to the lexical order when SIE is down after embedding', async (context) => {
  const { repo, embed, retrieve } = await revisionSetup(context, files);
  await embed(repo.commits[0]);
  sie.mode = 'down';
  const result = await retrieve(repo.commits[0], 'task3 and the login flow');
  strictEqual(result.search.mode, 'lexical');
  strictEqual(result.search.reason, 'SIE responded with status 503');
  ok(result.evidence.length > 0);
  strictEqual(result.evidence[0].name, 'task3');
  strictEqual(result.ranker.status, 'unavailable');
});

test('repeating a question does not embed it again', async (context) => {
  const { repo, embed, retrieve } = await revisionSetup(context, files);
  await embed(repo.commits[0]);
  const question = 'where do we handle login credentials';
  await retrieve(repo.commits[0], question);
  const encodes = () => sie.calls.filter((call) => call.operation === 'encode' && call.texts.includes(question)).length;
  strictEqual(encodes(), 1);
  await retrieve(repo.commits[0], question);
  strictEqual(encodes(), 1);
});

test('only the pinned revision is searched', async (context) => {
  const renamed = { ...files, 'src/zz-auth.ts': auth.replace('authenticate', 'verifyAccess') };
  const { repo, embed, retrieve } = await revisionSetup(context, files, renamed);
  const [older, newer] = repo.commits;
  await embed(older);
  await embed(newer);
  const atOlder = await retrieve(older, 'where do we handle login credentials');
  strictEqual(atOlder.evidence[0].name, 'authenticate');
  ok(atOlder.evidence.every((item) => item.commit === older));
  const atNewer = await retrieve(newer, 'where do we handle login credentials');
  strictEqual(atNewer.evidence[0].name, 'verifyAccess');
  ok(atNewer.evidence.every((item) => item.commit === newer));
});

test('a revision whose embeddings have not finished stays lexical while another is hybrid', async (context) => {
  const { repo, embed, retrieve } = await revisionSetup(context, files, { ...files, 'src/extra.ts': 'export const extra = 1;\n' });
  await embed(repo.commits[0]);
  strictEqual((await retrieve(repo.commits[0], 'login credentials')).search.mode, 'hybrid');
  strictEqual((await retrieve(repo.commits[1], 'login credentials')).search.mode, 'lexical');
});

test('merge retrieval adds semantic matches inside the merge scope', async (context) => {
  const base = { 'src/pay.ts': 'export function chargeCard(amount: number) {\n  return amount;\n}\n', 'src/other.ts': 'export const other = 1;\n' };
  const changed = { ...base, 'src/pay.ts': base['src/pay.ts'].replace('return amount;', 'return amount * 2;') };
  const repo = createMergeRepo(context, base, changed);
  const store = openStore(':memory:', [repo.repository([[7, 0, 1]])]);
  context.after(() => store.close());
  const repositoryPath = join(repo.root, 'acme', 'app.git');
  const semantic = createSemanticService({
    embeddings: store.embeddings,
    graph: store.graph,
    settings: { model: 'BAAI/bge-m3', batchSize: 16, baseUrl: sie.url, sleep: async () => {} },
    chunkCap: 500,
  });
  const app = createApp({ gitRoot: repo.root, store, graph: store.graph, semantic: semantic.search, rerank: { baseUrl: sie.url, sleep: async () => {} } });
  context.after(() => void app.close());
  const ask = async () =>
    (await app.inject({ method: 'POST', url: '/api/retrieve', payload: { repository: 'acme/app', merge: 7, question: 'how do we bill a customer', ranker: 'sie' } })).json() as Extract<RetrievalResult, { state: 'available' }>;

  const lexical = await ask();
  strictEqual(lexical.search.mode, 'lexical');
  strictEqual(lexical.evidence.length, 0);

  await indexRevision({ graph: store.graph, repositoryPath, repository: 'acme/app', commit: repo.commits[1] });
  await semantic.embed({ repository: 'acme/app', repositoryPath, commit: repo.commits[1] });
  const hybrid = await ask();
  strictEqual(hybrid.search.mode, 'hybrid');
  ok(hybrid.evidence.length > 0);
  strictEqual(hybrid.evidence[0].path, 'src/pay.ts');
  ok(hybrid.evidence.every((item) => item.merge === 7 && [repo.commits[0], repo.commits[1]].includes(item.commit)));
});

test('chat cites code found by meaning and stays lexical before embeddings finish', async (context) => {
  const { repo, embed, app } = await revisionSetup(context, files);
  const ask = async () =>
    (await app.inject({ method: 'POST', url: '/api/chat', payload: { repository: 'acme/app', revision: repo.commits[0], question: 'where do we handle login credentials', ranker: 'sie' } })).json();
  const cited = (answer: { citations: Array<{ symbol: string }> }) => answer.citations.map((citation) => citation.symbol);

  const before = await ask();
  ok(!cited(before).includes('authenticate'));
  ok(!before.actions.some((step: { outcome: string }) => step.outcome.includes('hybrid search')));

  await embed(repo.commits[0]);
  const after = await ask();
  ok(cited(after).includes('authenticate'));
  ok(after.actions.some((step: { step: string; outcome: string }) => step.step === 'retrieve' && step.outcome.includes('hybrid search')));
});
