import { deepStrictEqual, strictEqual } from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createApp } from '../src/server/app.ts';

function createFixture() {
  const gitRoot = mkdtempSync(join(tmpdir(), 'repo-master-source-'));
  const repository = join(gitRoot, 'acme', 'widgets.git');
  mkdirSync(join(repository, 'src'), { recursive: true });
  const git = (...args: string[]) => execFileSync('git', ['-C', repository, ...args], { encoding: 'utf8', env: { ...process.env, GIT_CONFIG_COUNT: '0' } }).trim();
  git('init', '--quiet');
  git('config', 'user.name', 'Repo Master fixture');
  git('config', 'user.email', 'fixture@users.noreply.github.com');
  git('config', 'commit.gpgsign', 'false');
  writeFileSync(join(repository, 'src', 'long.txt'), Array.from({ length: 500 }, (_, i) => `row ${i + 1}`).join('\n') + '\n');
  writeFileSync(join(repository, 'blob.bin'), Buffer.from([0, 1, 2]));
  git('add', '--all');
  git('commit', '--quiet', '-m', 'Initial');
  const commit = git('rev-parse', 'HEAD');
  return { gitRoot, commit, tree: git('rev-parse', 'HEAD^{tree}') };
}

test('reads a bounded line range at a pinned commit', async (context) => {
  const { gitRoot, commit, tree } = createFixture();
  const app = createApp({ gitRoot, catalog: [{ owner: 'acme', name: 'widgets', defaultBranch: 'main', merges: [] }] });
  context.after(async () => {
    await app.close();
    rmSync(gitRoot, { recursive: true, force: true });
  });
  const get = (revision: string, path: string, start: string, end: string) =>
    app.inject(
      `/api/repositories/acme/widgets/source?revision=${revision}&path=${encodeURIComponent(path)}&start=${start}&end=${end}`,
    );

  const ok = await get(commit, 'src/long.txt', '3', '4');
  strictEqual(ok.statusCode, 200);
  deepStrictEqual(ok.json(), {
    repository: 'acme/widgets',
    revision: commit,
    path: 'src/long.txt',
    start: 3,
    totalLines: 500,
    lines: [{ number: 3, text: 'row 3' }, { number: 4, text: 'row 4' }],
  });

  const tail = (await get(commit, 'src/long.txt', '499', '700')).json();
  deepStrictEqual(tail.lines.map((line: { number: number }) => line.number), [499, 500]);
  strictEqual((await get(commit, 'src/long.txt', '1', '400')).json().lines.length, 400);

  const status = async (...args: Parameters<typeof get>) => (await get(...args)).statusCode;
  strictEqual(await status(commit, 'src/long.txt', '1', '401'), 400);
  strictEqual(await status(commit, 'src/long.txt', '5', '4'), 400);
  strictEqual(await status(commit, 'src/long.txt', '0', '4'), 400);
  strictEqual(await status(commit, 'src/long.txt', 'a', '4'), 400);
  strictEqual(await status(commit, 'src/long.txt', '501', '502'), 400);
  for (const path of ['../x', '/etc/passwd', 'src/../src/long.txt', 'src//long.txt', './src/long.txt', '']) {
    strictEqual(await status(commit, path, '1', '2'), 400, path);
  }
  strictEqual(await status(commit, 'src', '1', '2'), 400);
  strictEqual(await status(commit, 'missing.txt', '1', '2'), 404);
  strictEqual(await status(commit, 'blob.bin', '1', '2'), 422);
  for (const revision of [tree, 'HEAD', commit.slice(0, 12), commit.toUpperCase(), 'f'.repeat(40)]) {
    strictEqual(await status(revision, 'src/long.txt', '1', '2') >= 400, true, revision);
  }
  strictEqual(await status(tree, 'src/long.txt', '1', '2'), 404);
  strictEqual(await status('HEAD', 'src/long.txt', '1', '2'), 400);
  strictEqual((await app.inject('/api/repositories/acme/other/source?revision=x&path=a&start=1&end=2')).statusCode, 404);
});
