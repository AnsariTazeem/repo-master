import { deepStrictEqual, ok, strictEqual } from 'node:assert/strict';
import { join } from 'node:path';
import { afterEach, beforeEach, test } from 'node:test';
import { chunkFile, contentHash, embedRevision, symbolUnit, type EmbedSettings } from '../src/server/embeddings/index.ts';
import { indexRevision } from '../src/server/indexing/index.ts';
import { openStore } from '../src/server/store/index.ts';
import { startFakeSie, type FakeSie } from './support/fake-sie.ts';
import { createMergeRepo } from './support/merge-repo.ts';

let sie: FakeSie;
const saved = process.env.SIE_API_KEY;
beforeEach(async () => {
  process.env.SIE_API_KEY = 'test-key';
  sie = await startFakeSie();
});
afterEach(async () => {
  if (saved === undefined) delete process.env.SIE_API_KEY;
  else process.env.SIE_API_KEY = saved;
  await sie.close();
});

const settings = (overrides: Partial<EmbedSettings> = {}): EmbedSettings => ({
  model: 'BAAI/bge-m3',
  batchSize: 4,
  baseUrl: sie.url,
  sleep: async () => {},
  ...overrides,
});

test('splits a file into windows of whole lines and skips windows without code', () => {
  const lines = Array.from({ length: 10 }, (_, index) => `line ${index + 1}`);
  const chunks = chunkFile('src/a.ts', lines, 4);
  deepStrictEqual(chunks.map((chunk) => [chunk.startLine, chunk.endLine]), [[1, 4], [5, 8], [9, 10]]);
  ok(chunks[0].text.startsWith('src/a.ts\nline 1'));
  const sparse = chunkFile('src/b.ts', ['code', '', '', '', '   ', '', '', '', 'more'], 4);
  deepStrictEqual(sparse.map((chunk) => [chunk.startLine, chunk.endLine]), [[1, 4], [9, 9]]);
  deepStrictEqual(chunkFile('src/c.ts', []), []);
});

test('chunks of equal text hash equally and different text hashes differently', () => {
  const [first] = chunkFile('src/a.ts', ['same']);
  const [again] = chunkFile('src/a.ts', ['same']);
  const [other] = chunkFile('src/a.ts', ['different']);
  strictEqual(first.hash, again.hash);
  strictEqual(first.hash, contentHash(first.text));
  ok(first.hash !== other.hash);
});

test('a symbol unit is clipped to the symbol limit and named after the symbol', () => {
  const lines = Array.from({ length: 200 }, (_, index) => `row ${index + 1}`);
  const unit = symbolUnit('src/a.ts', lines, { id: 'symbol:src/a.ts#big', name: 'big', startLine: 10, endLine: 150 })!;
  deepStrictEqual([unit.startLine, unit.endLine, unit.kind, unit.nodeId], [10, 69, 'symbol', 'symbol:src/a.ts#big']);
  ok(unit.text.startsWith('src/a.ts\nbig\nrow 10'));
  strictEqual(symbolUnit('src/a.ts', lines, { id: 'x', name: 'x', startLine: 500, endLine: 600 }), undefined);
});

const files = {
  'src/auth.ts': 'export function authenticate(user: string) {\n  return user.length > 0;\n}\n// end\n',
  'src/format.ts': 'export function formatDate(value: number) {\n  return String(value);\n}\n// end\n',
};

async function indexed(context: { after(fn: () => void): void }, ...revisions: Array<Record<string, string>>) {
  const repo = createMergeRepo(context as never, ...revisions);
  const store = openStore(':memory:', []);
  context.after(() => store.close());
  const repositoryPath = join(repo.root, 'acme', 'app.git');
  for (const commit of repo.commits) {
    await indexRevision({ graph: store.graph, repositoryPath, repository: 'acme/app', commit, changedPaths: Object.keys(revisions.at(-1)!) });
  }
  return { store, repo, repositoryPath };
}

test('embeds the symbols and chunks of a revision in batches and reports progress', async (context) => {
  const { store, repo, repositoryPath } = await indexed(context, files);
  const seen: string[] = [];
  const progress = await embedRevision({
    store: store.embeddings,
    graph: store.graph,
    repositoryPath,
    repository: 'acme/app',
    commit: repo.commits[0],
    settings: settings({ batchSize: 3 }),
    chunkCap: 100,
    onProgress: (item) => void seen.push(`${item.status}:${item.done}/${item.total}`),
  });
  deepStrictEqual(progress, { status: 'done', done: 4, total: 4 });
  strictEqual(sie.encoded(), 4);
  strictEqual(sie.calls.length, 2);
  ok(sie.calls.every((call) => call.operation === 'encode' && call.model === 'BAAI/bge-m3'));
  deepStrictEqual(seen, ['running:0/4', 'running:3/4', 'running:4/4', 'done:4/4']);
  deepStrictEqual(store.embeddings.progress('acme/app', repo.commits[0], 'BAAI/bge-m3'), progress);
  const units = store.embeddings.loadUnits('acme/app', [repo.commits[0]], 'BAAI/bge-m3');
  deepStrictEqual(units.map((unit) => `${unit.kind}:${unit.path}:${unit.startLine}-${unit.endLine}`), [
    'symbol:src/auth.ts:1-3',
    'chunk:src/auth.ts:1-4',
    'symbol:src/format.ts:1-3',
    'chunk:src/format.ts:1-4',
  ]);
  strictEqual(units[0].vector.dense.length, 512);
  ok(Math.abs(units[0].vector.dense.reduce((sum, value) => sum + value * value, 0) - 1) < 1e-5);
});

test('unchanged code is never embedded twice, across revisions or repeated runs', async (context) => {
  const next = { ...files, 'src/format.ts': 'export function formatDate(value: number) {\n  return `${value}`;\n}\n// end\n' };
  const { store, repo, repositoryPath } = await indexed(context, files, next);
  const run = (commit: string) =>
    embedRevision({ store: store.embeddings, graph: store.graph, repositoryPath, repository: 'acme/app', commit, settings: settings(), chunkCap: 100 });
  await run(repo.commits[0]);
  strictEqual(sie.encoded(), 4);
  await run(repo.commits[1]);
  // Only the changed file's symbol and chunk are new.
  strictEqual(sie.encoded(), 6);
  await run(repo.commits[1]);
  strictEqual(sie.encoded(), 6);
});

test('keeps symbols first and honours the chunk cap', async (context) => {
  const { store, repo, repositoryPath } = await indexed(context, files);
  const progress = await embedRevision({
    store: store.embeddings, graph: store.graph, repositoryPath, repository: 'acme/app', commit: repo.commits[0], settings: settings(), chunkCap: 2,
  });
  deepStrictEqual(progress, { status: 'done', done: 2, total: 2, capped: true });
  const units = store.embeddings.loadUnits('acme/app', [repo.commits[0]], 'BAAI/bge-m3');
  deepStrictEqual(units.map((unit) => unit.kind), ['symbol', 'symbol']);
  strictEqual(sie.encoded(), 2);
});

test('applies the chunk cap to each revision, not across revisions', async (context) => {
  const next = { ...files, 'src/format.ts': 'export function formatDate(value: number) {\n  return `${value}`;\n}\n// end\n' };
  const { store, repo, repositoryPath } = await indexed(context, files, next);
  const run = (commit: string) =>
    embedRevision({ store: store.embeddings, graph: store.graph, repositoryPath, repository: 'acme/app', commit, settings: settings(), chunkCap: 2 });
  deepStrictEqual(await run(repo.commits[0]), { status: 'done', done: 2, total: 2, capped: true });
  deepStrictEqual(await run(repo.commits[1]), { status: 'done', done: 2, total: 2, capped: true });
  strictEqual(store.embeddings.loadUnits('acme/app', [repo.commits[1]], 'BAAI/bge-m3').length, 2);
});

test('records that embedding was unavailable when SIE fails and keeps what was stored', async (context) => {
  const { store, repo, repositoryPath } = await indexed(context, files);
  sie.mode = 'down';
  const progress = await embedRevision({
    store: store.embeddings, graph: store.graph, repositoryPath, repository: 'acme/app', commit: repo.commits[0], settings: settings(), chunkCap: 100,
  });
  strictEqual(progress?.status, 'unavailable');
  strictEqual(progress?.done, 0);
  strictEqual(store.embeddings.progress('acme/app', repo.commits[0], 'BAAI/bge-m3')?.status, 'unavailable');
  strictEqual(store.embeddings.loadUnits('acme/app', [repo.commits[0]], 'BAAI/bge-m3').length, 0);
  sie.mode = 'ok';
  const retried = await embedRevision({
    store: store.embeddings, graph: store.graph, repositoryPath, repository: 'acme/app', commit: repo.commits[0], settings: settings(), chunkCap: 100,
  });
  strictEqual(retried?.status, 'done');
});

test('rejects malformed embeddings instead of storing them', async (context) => {
  const { store, repo, repositoryPath } = await indexed(context, files);
  sie.mode = 'garbage';
  const progress = await embedRevision({
    store: store.embeddings, graph: store.graph, repositoryPath, repository: 'acme/app', commit: repo.commits[0], settings: settings(), chunkCap: 100,
  });
  strictEqual(progress?.status, 'unavailable');
  strictEqual(store.embeddings.getVectors('BAAI/bge-m3', ['x']).size, 0);
});

test('removing a repository drops its units and the vectors only it used', async (context) => {
  const { store, repo, repositoryPath } = await indexed(context, files);
  await embedRevision({ store: store.embeddings, graph: store.graph, repositoryPath, repository: 'acme/app', commit: repo.commits[0], settings: settings(), chunkCap: 100 });
  const hashes = store.embeddings.loadUnits('acme/app', [repo.commits[0]], 'BAAI/bge-m3').map((unit) => unit.hash);
  strictEqual(store.embeddings.getVectors('BAAI/bge-m3', hashes).size, hashes.length);
  store.embeddings.removeRepository('acme/app');
  strictEqual(store.embeddings.getVectors('BAAI/bge-m3', hashes).size, 0);
  strictEqual(store.embeddings.progress('acme/app', repo.commits[0], 'BAAI/bge-m3'), undefined);
});
