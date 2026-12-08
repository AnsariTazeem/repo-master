// Offline check of the fixture fetch against small local bare source repositories.
import { deepStrictEqual, strictEqual } from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { RepositoryRecord } from '../src/server/repositories/catalog.ts';
import { remoteUrl } from '../src/server/merges/fetch.ts';
import { localRepositoryPath } from '../src/server/merges/inventory.ts';

const git = (cwd: string, ...args: string[]) =>
  execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8', env: { ...process.env, GIT_TERMINAL_PROMPT: '0', GIT_CONFIG_COUNT: '0' } }).trim();

function createSource(base: string, owner: string, name: string) {
  const work = join(base, 'work', owner, name);
  mkdirSync(work, { recursive: true });
  git(work, 'init', '--quiet', '-b', 'main');
  git(work, 'config', 'user.name', 'Fixture');
  git(work, 'config', 'user.email', 'fixture@example.com');
  writeFileSync(join(work, 'a.txt'), 'one\n');
  git(work, 'add', '.');
  git(work, 'commit', '--quiet', '-m', 'before');
  const before = git(work, 'rev-parse', 'HEAD');
  writeFileSync(join(work, 'a.txt'), 'two\n');
  writeFileSync(join(work, 'b.txt'), 'new\n');
  git(work, 'add', '.');
  git(work, 'commit', '--quiet', '-m', 'landed');
  const landed = git(work, 'rev-parse', 'HEAD');

  const bare = join(base, 'remotes', owner, `${name}.git`);
  mkdirSync(join(base, 'remotes', owner), { recursive: true });
  git(base, 'clone', '--quiet', '--bare', work, bare);
  git(bare, 'config', 'uploadpack.allowAnySHA1InWant', 'true');
  return { before, landed };
}

test('the default remote URL is built from the GitHub prefix', () => {
  strictEqual(remoteUrl({ owner: 'cli', name: 'cli' }), 'https://github.com/cli/cli.git');
  strictEqual(remoteUrl({ owner: 'cli', name: 'cli' }, '/srv/sources'), '/srv/sources/cli/cli.git');
});

test('fetch-fixture fetches pinned commits and blobs from REPO_MASTER_FETCH_BASE', (context) => {
  const base = mkdtempSync(join(tmpdir(), 'fetch-fixture-'));
  context.after(() => rmSync(base, { recursive: true, force: true }));

  const first = createSource(base, 'acme', 'one');
  const second = createSource(base, 'acme', 'two.js');
  const catalog: RepositoryRecord[] = [
    { owner: 'acme', name: 'one', defaultBranch: 'main', merges: [{ number: 1, url: 'u', ...first }] },
    { owner: 'acme', name: 'two.js', defaultBranch: 'main', merges: [{ number: 2, url: 'u', ...second }] },
  ];

  const gitRoot = join(base, 'git');
  execFileSync(
    process.execPath,
    [
      '--input-type=module',
      '-e',
      `import { fetchPinnedRevisions } from ${JSON.stringify(new URL('../src/server/merges/fetch.ts', import.meta.url).href)};
       fetchPinnedRevisions(JSON.parse(process.env.CATALOG), process.env.REPO_MASTER_GIT_ROOT, {
         base: process.env.REPO_MASTER_FETCH_BASE, quiet: true });`,
    ],
    {
      env: {
        ...process.env,
        CATALOG: JSON.stringify(catalog),
        REPO_MASTER_GIT_ROOT: gitRoot,
        REPO_MASTER_FETCH_BASE: join(base, 'remotes'),
      },
    },
  );

  for (const [repository, revisions] of [
    [catalog[0], first],
    [catalog[1], second],
  ] as const) {
    const path = localRepositoryPath(gitRoot, repository);
    strictEqual(git(path, 'cat-file', '-t', revisions.before), 'commit');
    strictEqual(git(path, 'cat-file', '-t', revisions.landed), 'commit');
    strictEqual(git(path, 'show', `${revisions.landed}:a.txt`), 'two');
    strictEqual(git(path, 'show', `${revisions.before}:a.txt`), 'one');
    deepStrictEqual(git(path, 'diff', '--name-status', revisions.before, revisions.landed).split('\n'), [
      'M\ta.txt',
      'A\tb.txt',
    ]);
  }
});
