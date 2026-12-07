import { deepStrictEqual, ok, strictEqual } from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { defaultFetchLimits, fetchBlobs, fetchLimits, missingBlobIds } from '../src/server/git/blob-fetch.ts';
import { createBloblessCopy, createSourceRepository, gitIn, largeText, missingBlobs } from './support/blobless-repo.ts';

const fileSize = 20_000;

function setup(context: TestContext, count = 10) {
  const source = createSourceRepository();
  context.after(source.remove);
  const files = Object.fromEntries(Array.from({ length: count }, (_, index) => [`data/file-${index}.txt`, largeText(index, fileSize)]));
  const commit = source.commit({ ...files, 'src/main.ts': 'export const main = 1;\n' }, 'Add files');
  const copy = createBloblessCopy(source.dir, [commit]);
  context.after(copy.remove);
  return { source, commit, path: copy.path };
}

const wantedPaths = (commit: string, paths: string[]) => paths.map((path) => ({ commit, path }));

test('fetches exactly the named files and leaves the rest without contents', async (context) => {
  const { commit, path } = setup(context);
  strictEqual(missingBlobs(path, commit).length, 11);

  const report = await fetchBlobs(path, wantedPaths(commit, ['src/main.ts', 'data/file-3.txt']));
  deepStrictEqual(report.skipped, []);
  strictEqual(report.requested, 2);
  strictEqual(report.fetched, 2);
  strictEqual(report.files, 2);
  strictEqual(missingBlobs(path, commit).length, 9);
  strictEqual(gitIn(path, 'show', `${commit}:src/main.ts`), 'export const main = 1;');
});

test('stops at the byte limit and lists the rest as skipped', async (context) => {
  const { commit, path } = setup(context);
  const paths = Array.from({ length: 10 }, (_, index) => `data/file-${index}.txt`);
  const limits = { maxBytes: fileSize * 4 + 100, maxFiles: 100 };

  const report = await fetchBlobs(path, wantedPaths(commit, paths), limits);
  strictEqual(report.files, 4);
  ok(report.bytes <= limits.maxBytes, `${report.bytes} bytes`);
  deepStrictEqual(report.skipped, paths.slice(4).map((item) => ({ commit, path: item, reason: 'limit' })));
  strictEqual(missingBlobs(path, commit).length, 7);
});

test('stops at the file limit', async (context) => {
  const { commit, path } = setup(context);
  const paths = Array.from({ length: 10 }, (_, index) => `data/file-${index}.txt`);
  const report = await fetchBlobs(path, wantedPaths(commit, paths), { maxBytes: 1e9, maxFiles: 3 });
  strictEqual(report.files, 3);
  strictEqual(report.skipped.length, 7);
  ok(report.skipped.every((item) => item.reason === 'limit'));
});

test('files already present count toward the limits and are not fetched again', async (context) => {
  const { commit, path } = setup(context);
  await fetchBlobs(path, wantedPaths(commit, ['data/file-0.txt', 'data/file-1.txt']));
  const report = await fetchBlobs(path, wantedPaths(commit, ['data/file-0.txt', 'data/file-1.txt', 'data/file-2.txt']), {
    maxBytes: fileSize * 2 + 100,
    maxFiles: 100,
  });
  strictEqual(report.fetched, 0);
  strictEqual(report.files, 2);
  deepStrictEqual(report.skipped, [{ commit, path: 'data/file-2.txt', reason: 'limit' }]);
});

test('a blob the remote cannot provide is reported per file while the others are fetched', async (context) => {
  const { commit, path } = setup(context);
  // A second remote holds only some of the same file contents.
  const partial = createSourceRepository();
  context.after(partial.remove);
  partial.commit({ 'data/file-0.txt': largeText(0, fileSize), 'src/main.ts': 'export const main = 1;\n' }, 'Partial copy');
  gitIn(path, 'config', 'remote.origin.url', partial.dir);

  const report = await fetchBlobs(path, wantedPaths(commit, ['data/file-0.txt', 'data/file-1.txt', 'src/main.ts', 'data/file-2.txt']));
  deepStrictEqual(report.skipped, [
    { commit, path: 'data/file-1.txt', reason: 'unavailable' },
    { commit, path: 'data/file-2.txt', reason: 'unavailable' },
  ]);
  strictEqual(report.fetched, 2);
});

test('without a remote, missing files are unavailable and nothing throws', async (context) => {
  const { commit, path } = setup(context, 2);
  gitIn(path, 'config', '--unset', 'remote.origin.url');
  const report = await fetchBlobs(path, wantedPaths(commit, ['data/file-0.txt', 'not/here.ts']));
  strictEqual(report.requested, 1);
  deepStrictEqual(report.skipped, [{ commit, path: 'data/file-0.txt', reason: 'unavailable' }]);
});

test('missing blob IDs come from the tree without reading any blob', async (context) => {
  const { commit, path } = setup(context, 2);
  strictEqual((await missingBlobIds(path, commit)).size, 3);
});

test('limits come from the environment with safe defaults', (context) => {
  const previous = { bytes: process.env.REPO_MASTER_FETCH_BYTES, files: process.env.REPO_MASTER_FETCH_FILES };
  context.after(() => {
    for (const [key, value] of [['REPO_MASTER_FETCH_BYTES', previous.bytes], ['REPO_MASTER_FETCH_FILES', previous.files]] as const) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
  delete process.env.REPO_MASTER_FETCH_BYTES;
  delete process.env.REPO_MASTER_FETCH_FILES;
  deepStrictEqual(fetchLimits(), defaultFetchLimits);
  strictEqual(defaultFetchLimits.maxBytes, 64 * 1024 * 1024);
  process.env.REPO_MASTER_FETCH_BYTES = '1048576';
  process.env.REPO_MASTER_FETCH_FILES = '12';
  deepStrictEqual(fetchLimits(), { maxBytes: 1048576, maxFiles: 12 });
  process.env.REPO_MASTER_FETCH_BYTES = '-5';
  process.env.REPO_MASTER_FETCH_FILES = 'lots';
  deepStrictEqual(fetchLimits(), defaultFetchLimits);
});
