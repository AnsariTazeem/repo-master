import { execFileSync } from 'node:child_process';
import { deepStrictEqual, strictEqual } from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createApp } from '../src/server/app.ts';
import { maxTreeEntries } from '../src/server/git/tree.ts';
import type { RepositoryRecord } from '../src/server/repositories/catalog.ts';
import { createRevision } from './git-fixture.ts';

function setup(files: Record<string, string | Buffer>) {
  const revision = createRevision(files);
  const gitRoot = mkdtempSync(join(tmpdir(), 'repo-master-tree-'));
  mkdirSync(join(gitRoot, 'acme'));
  symlinkSync(revision.dir, join(gitRoot, 'acme', 'widgets.git'));
  const catalog: RepositoryRecord[] = [{ owner: 'acme', name: 'widgets', defaultBranch: 'main', merges: [] }];
  const app = createApp({ gitRoot, catalog });
  return {
    app,
    commit: revision.commit,
    git: revision.git,
    tree: (query: string) => app.inject(`/api/repositories/acme/widgets/tree?${query}`),
    remove: async () => {
      await app.close();
      revision.remove();
      rmSync(gitRoot, { recursive: true, force: true });
    },
  };
}

test('tree level lists directories first with file counts', async (context) => {
  const repo = setup({
    'README.md': '12345',
    'apps/a/one.ts': 'aa',
    'apps/a/deep/two.ts': 'bbb',
    'apps/b.ts': 'c',
    'packages/p.ts': 'dddd',
  });
  context.after(repo.remove);

  const root = await repo.tree(`revision=${repo.commit}`);
  strictEqual(root.statusCode, 200);
  deepStrictEqual(root.json(), {
    repository: 'acme/widgets',
    revision: repo.commit,
    path: '',
    entries: [
      { name: 'apps', path: 'apps', kind: 'directory', fileCount: 3 },
      { name: 'packages', path: 'packages', kind: 'directory', fileCount: 1 },
      { name: 'README.md', path: 'README.md', kind: 'file', fileCount: 1 },
    ],
    total: 3,
    omitted: 0,
  });

  const apps = (await repo.tree(`revision=${repo.commit}&path=apps`)).json();
  deepStrictEqual(
    apps.entries.map((entry: { path: string; kind: string; fileCount: number }) => [entry.path, entry.kind, entry.fileCount]),
    [['apps/a', 'directory', 2], ['apps/b.ts', 'file', 1]],
  );
});

test('tree level is bounded and counts the entries left out', async (context) => {
  const files: Record<string, string> = {};
  for (let index = 0; index < maxTreeEntries + 20; index += 1) files[`bulk/f${String(index).padStart(4, '0')}.txt`] = 'x';
  const repo = setup(files);
  context.after(repo.remove);

  const body = (await repo.tree(`revision=${repo.commit}&path=bulk`)).json();
  strictEqual(body.entries.length, maxTreeEntries);
  strictEqual(body.total, maxTreeEntries + 20);
  strictEqual(body.omitted, 20);
  const root = (await repo.tree(`revision=${repo.commit}`)).json();
  strictEqual(root.entries[0].fileCount, maxTreeEntries + 20);
});

test('tree level rejects revisions that are not commits and bad paths', async (context) => {
  const repo = setup({ 'dir/file.txt': 'x' });
  context.after(repo.remove);
  const treeId = repo.git('rev-parse', 'HEAD^{tree}').trim();
  strictEqual((await repo.tree(`revision=${treeId}`)).statusCode, 400);

  strictEqual((await repo.tree('')).statusCode, 400);
  strictEqual((await repo.tree('revision=main')).statusCode, 400);
  strictEqual((await repo.tree(`revision=${'0'.repeat(40)}`)).statusCode, 404);
  for (const path of ['../x', '/abs', 'a//b', 'a/./b', 'a%5Cb', 'dir/']) {
    strictEqual((await repo.tree(`revision=${repo.commit}&path=${path}`)).statusCode, 400, path);
  }
  strictEqual((await repo.tree(`revision=${repo.commit}&path=missing`)).statusCode, 404);
  strictEqual((await repo.tree(`revision=${repo.commit}&path=dir/file.txt`)).statusCode, 400);
});

test('tree level reports an unknown repository', async (context) => {
  const repo = setup({ 'a.txt': 'x' });
  context.after(repo.remove);
  const response = await repo.app.inject(`/api/repositories/acme/other/tree?revision=${repo.commit}`);
  strictEqual(response.statusCode, 404);
});

test('tree level works on a blobless clone that has no file contents', async (context) => {
  const source = createRevision({ 'README.md': 'hello', 'src/a/one.ts': 'aa', 'src/a/deep/two.ts': 'bbb', 'src/b.ts': 'c' });
  const gitRoot = mkdtempSync(join(tmpdir(), 'repo-master-blobless-'));
  mkdirSync(join(gitRoot, 'acme'));
  const clone = join(gitRoot, 'acme', 'widgets.git');
  source.git('config', 'uploadpack.allowFilter', 'true');
  source.git('config', 'uploadpack.allowAnySHA1InWant', 'true');
  execFileSync('git', ['clone', '-q', '--bare', '--filter=blob:none', `file://${source.dir}`, clone], {
    env: { ...process.env, GIT_CONFIG_COUNT: '0' },
  });
  const previous = process.env.GIT_NO_LAZY_FETCH;
  process.env.GIT_NO_LAZY_FETCH = '1';
  const app = createApp({ gitRoot, catalog: [{ owner: 'acme', name: 'widgets', defaultBranch: 'main', merges: [] }] });
  context.after(async () => {
    if (previous === undefined) delete process.env.GIT_NO_LAZY_FETCH;
    else process.env.GIT_NO_LAZY_FETCH = previous;
    await app.close();
    source.remove();
    rmSync(gitRoot, { recursive: true, force: true });
  });

  strictEqual(execFileSync('git', ['-C', clone, 'config', 'remote.origin.partialclonefilter'], { encoding: 'utf8' }).trim(), 'blob:none');
  const query = (extra: string) => app.inject(`/api/repositories/acme/widgets/tree?revision=${source.commit}${extra}`);
  const root = await query('');
  strictEqual(root.statusCode, 200);
  deepStrictEqual(root.json().entries.map((entry: { path: string; kind: string; fileCount: number }) => [entry.path, entry.kind, entry.fileCount]), [
    ['src', 'directory', 3],
    ['README.md', 'file', 1],
  ]);
  const nested = await query('&path=src');
  strictEqual(nested.statusCode, 200);
  deepStrictEqual(nested.json().entries.map((entry: { path: string; kind: string; fileCount: number }) => [entry.path, entry.kind, entry.fileCount]), [
    ['src/a', 'directory', 2],
    ['src/b.ts', 'file', 1],
  ]);
});
