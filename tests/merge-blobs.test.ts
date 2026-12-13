import { deepStrictEqual, ok, strictEqual } from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { readFilePatch } from '../src/server/merges/file-patch.ts';
import { readSourceRange } from '../src/server/git/source-range.ts';
import { indexRevision } from '../src/server/indexing/index-revision.ts';
import { readRevisionBlobs } from '../src/server/indexing/revision-files.ts';
import { clearPreparedMerges, mergeFiles, prepareMergeBlobs } from '../src/server/merges/merge-blobs.ts';
import { clearPreparedSources } from '../src/server/indexing/index.ts';
import { findTestReferences, clearTestReferenceCache } from '../src/server/retrieval/test-references.ts';
import { isTestPath } from '../src/server/retrieval/evidence.ts';
import { openStore } from '../src/server/store/store.ts';
import { createBloblessCopy, createSourceRepository, gitIn, largeText, missingBlobs } from './support/blobless-repo.ts';

function setup(context: TestContext) {
  clearPreparedMerges();
  clearPreparedSources();
  const source = createSourceRepository();
  context.after(source.remove);
  const assets = Object.fromEntries(Array.from({ length: 6 }, (_, index) => [`assets/image-${index}.txt`, largeText(index, 50_000)]));
  const before = source.commit(
    {
      ...assets,
      'src/app/util.ts': 'export function helper() {\n  return 1;\n}\n',
      'src/app/card.ts': "import { helper } from './util';\nexport const card = () => helper();\n",
      'src/app/util.test.ts': "import { helper } from './util';\nhelper();\n",
      'src/other/far.ts': 'export const far = 1;\n',
      // Shallow files read to detect packages, so the files above are fetched only when a merge needs them.
      ...Object.fromEntries(['0a', '0b', '0c'].map((name) => [`src/app/${name}.ts`, `export const v${name} = 1;\n`])),
    },
    'Initial',
  );
  const landed = source.commit({ 'src/app/util.ts': 'export function helper() {\n  return 2;\n}\n' }, 'Change helper');
  const copy = createBloblessCopy(source.dir, [before, landed]);
  context.after(copy.remove);
  return { source, before, landed, path: copy.path };
}

const blobOf = (path: string, commit: string, file: string) => gitIn(path, 'rev-parse', `${commit}:${file}`);

test('a merge wants its changed files on both sides', async (context) => {
  const { before, landed, path } = setup(context);
  deepStrictEqual(await mergeFiles(path, { before, landed }), [
    { commit: landed, path: 'src/app/util.ts' },
    { commit: before, path: 'src/app/util.ts' },
  ]);
});

test('preparing a merge fetches its changed files, and indexing fetches the source files it searches', async (context) => {
  const { before, landed, path } = setup(context);
  const report = await prepareMergeBlobs(path, { before, landed });
  deepStrictEqual(report.skipped, []);
  ok(report.bytes < 1_000, `${report.bytes} bytes`);
  ok(new Set(missingBlobs(path, before, landed)).has(blobOf(path, landed, 'src/app/card.ts')));

  const patch = await readFilePatch(path, before, landed, 'src/app/util.ts');
  strictEqual(patch.state, 'available');

  const store = openStore(':memory:', []);
  context.after(() => store.close());
  const graph = store.graph;
  const options = { graph, repositoryPath: path, repository: 'acme/widgets', commit: landed, changedPaths: ['src/app/util.ts'], blobs: report };
  const partial = await indexRevision(options);
  ok((partial.snapshot.coverage.search?.notDownloaded ?? 0) > 0);
  ok(new Set(missingBlobs(path, before, landed)).has(blobOf(path, landed, 'src/app/card.ts')));

  const { snapshot, created } = await indexRevision({ ...options, prepareSources: true });
  strictEqual(created, true, 'background indexing refreshed the incomplete snapshot');
  const missing = new Set(missingBlobs(path, before, landed));
  for (let index = 0; index < 6; index += 1) ok(missing.has(blobOf(path, landed, `assets/image-${index}.txt`)));
  ok(!missing.has(blobOf(path, landed, 'src/app/card.ts')));
  strictEqual(graph.readGaps({ repository: 'acme/widgets', commit: landed }, { limit: 100 }).filter((gap) => gap.kind === 'unreadable-file').length, 0);
  strictEqual(snapshot.coverage.sourceFileCount, 3);
  deepStrictEqual(graph.readImporters({ repository: 'acme/widgets', commit: landed }, ['src/app/util.ts']), ['src/app/card.ts', 'src/app/util.test.ts']);
});

test('a file that cannot be fetched yields file-level states and never a crash', async (context) => {
  const { before, landed, path } = setup(context);
  gitIn(path, 'config', 'remote.origin.url', `${path}-nowhere`);

  const patch = await readFilePatch(path, before, landed, 'src/app/util.ts');
  strictEqual(patch.state, 'missing');
  ok('reason' in patch && patch.reason.includes('could not be fetched'));

  const blobs = await readRevisionBlobs(path, landed, ['src/app/util.ts', 'src/app/card.ts']);
  deepStrictEqual(blobs, [
    { path: 'src/app/util.ts', skipped: 'missing' },
    { path: 'src/app/card.ts', skipped: 'missing' },
  ]);

  const range = await readSourceRange(path, landed, 'src/app/util.ts', 1, 2);
  strictEqual(range.state, 'not-found');
  strictEqual((await readSourceRange(path, landed, 'src/app', 1, 2)).state, 'invalid');

  const store = openStore(':memory:', []);
  context.after(() => store.close());
  const graph = store.graph;
  await indexRevision({ graph, repositoryPath: path, repository: 'acme/widgets', commit: landed, changedPaths: ['src/app/util.ts'] });
  const unreadable = graph.readGaps({ repository: 'acme/widgets', commit: landed }, { limit: 100 }).filter((gap) => gap.kind === 'unreadable-file');
  ok(unreadable.some((gap) => gap.path === 'src/app/util.ts'));

  clearTestReferenceCache();
  deepStrictEqual(await findTestReferences(path, landed, ['helper'], isTestPath), { ok: true, paths: [] });
});

test('files beyond the merge limit are reported as not fetched in patches and index coverage', async (context) => {
  const { before, landed, path } = setup(context);
  const limits = { maxBytes: 1_000_000, maxFiles: 1 };
  const report = await prepareMergeBlobs(path, { before, landed }, limits);
  deepStrictEqual(report.skipped, [{ commit: before, path: 'src/app/util.ts', reason: 'limit' }]);

  const store = openStore(':memory:', []);
  context.after(() => store.close());
  const graph = store.graph;
  await indexRevision({ graph, repositoryPath: path, repository: 'acme/widgets', commit: before, changedPaths: ['src/app/util.ts'], blobs: report });
  const gaps = graph.readGaps({ repository: 'acme/widgets', commit: before }, { limit: 100 });
  ok(gaps.some((gap) => gap.kind === 'unreadable-file' && gap.detail.includes('fetch limit')));
  ok(gaps.some((gap) => gap.kind === 'budget' && gap.detail.includes('not fetched')));
});
