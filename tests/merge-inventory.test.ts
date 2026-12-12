import { deepStrictEqual, strictEqual } from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createApp } from '../src/server/app.ts';
import type { RepositoryRecord } from '../src/server/repositories/catalog.ts';

const missing = 'f'.repeat(40);

function createFixture() {
  const gitRoot = mkdtempSync(join(tmpdir(), 'repo-master-merges-'));
  const repository = join(gitRoot, 'acme', 'widgets.git');
  mkdirSync(repository, { recursive: true });
  const git = (...args: string[]) => execFileSync('git', ['-C', repository, ...args], { encoding: 'utf8', env: { ...process.env, GIT_CONFIG_COUNT: '0' } }).trim();

  git('init', '--quiet');
  git('config', 'user.name', 'Repo Master fixture');
  git('config', 'user.email', 'fixture@users.noreply.github.com');
  git('config', 'commit.gpgsign', 'false');
  git('config', 'core.hooksPath', '/dev/null');
  writeFileSync(join(repository, 'kept.txt'), 'old');
  git('add', '--all');
  git('commit', '--quiet', '-m', 'Before merge');
  const before = git('rev-parse', 'HEAD');
  writeFileSync(join(repository, 'kept.txt'), 'new');
  writeFileSync(join(repository, 'added.txt'), 'added');
  git('add', '--all');
  git('commit', '--quiet', '-m', 'Landed merge');
  const landed = git('rev-parse', 'HEAD');

  const catalog: RepositoryRecord[] = [
    {
      owner: 'acme',
      name: 'widgets',
      defaultBranch: 'main',
      merges: [
        { number: 7, url: 'https://github.com/acme/widgets/pull/7', before, landed },
        { number: 8, url: 'https://github.com/acme/widgets/pull/8', before, landed: missing },
      ],
    },
  ];
  return { gitRoot, catalog, before, landed };
}

test('lists repositories and their merged PRs from the catalog', async (context) => {
  const { gitRoot, catalog, before, landed } = createFixture();
  const app = createApp({ gitRoot, catalog });
  context.after(async () => {
    await app.close();
    rmSync(gitRoot, { recursive: true, force: true });
  });

  deepStrictEqual((await app.inject('/api/repositories')).json(), {
    repositories: [{ id: 'acme/widgets', owner: 'acme', name: 'widgets', defaultBranch: 'main', status: 'ready' }],
  });
  const merges = (await app.inject('/api/repositories/acme/widgets/merges')).json();
  strictEqual(merges.defaultBranch, 'main');
  deepStrictEqual(merges.merges[0], { number: 7, url: catalog[0].merges[0].url, before, landed, status: 'ready' });
  strictEqual((await app.inject('/api/repositories/acme/other/merges')).statusCode, 404);
});

test('serves the landed inventory through the Git reader', async (context) => {
  const { gitRoot, catalog, before, landed } = createFixture();
  const app = createApp({ gitRoot, catalog });
  context.after(async () => {
    await app.close();
    rmSync(gitRoot, { recursive: true, force: true });
  });

  const response = await app.inject('/api/repositories/acme/widgets/merges/7/inventory');
  strictEqual(response.statusCode, 200);
  deepStrictEqual(response.json(), {
    repository: 'acme/widgets',
    merge: 7,
    comparison: { before, landed },
    state: 'available',
    files: [
      { status: 'A', path: 'added.txt' },
      { status: 'M', path: 'kept.txt' },
    ],
    lineCounts: {
      'added.txt': { added: 1, removed: 0 },
      'kept.txt': { added: 1, removed: 1 },
    },
  });
});

test('reports an unavailable comparison and keeps the pinned revisions when Git data is missing', async (context) => {
  const { gitRoot, catalog, before } = createFixture();
  const withRepository = createApp({ gitRoot, catalog });
  const withoutGitRoot = createApp({ catalog });
  const emptyRoot = mkdtempSync(join(tmpdir(), 'repo-master-empty-'));
  const withoutRepository = createApp({ gitRoot: emptyRoot, catalog });
  context.after(async () => {
    await Promise.all([withRepository.close(), withoutGitRoot.close(), withoutRepository.close()]);
    rmSync(gitRoot, { recursive: true, force: true });
    rmSync(emptyRoot, { recursive: true, force: true });
  });

  const missingCommit = (await withRepository.inject('/api/repositories/acme/widgets/merges/8/inventory')).json();
  deepStrictEqual(missingCommit, {
    repository: 'acme/widgets',
    merge: 8,
    comparison: { before, landed: missing },
    state: 'unavailable',
    reason: 'The pinned revisions could not be read from the local Git data.',
  });

  for (const app of [withoutGitRoot, withoutRepository]) {
    const body = (await app.inject('/api/repositories/acme/widgets/merges/7/inventory')).json();
    strictEqual(body.state, 'unavailable');
    strictEqual(body.reason, 'No local Git data is available for acme/widgets.');
    strictEqual(body.comparison.before, before);
    strictEqual('files' in body, false);
  }
});

test('rejects unknown or malformed merge selections', async (context) => {
  const { gitRoot, catalog } = createFixture();
  const app = createApp({ gitRoot, catalog });
  context.after(async () => {
    await app.close();
    rmSync(gitRoot, { recursive: true, force: true });
  });

  for (const number of ['9', '07', '7.0', '-7']) {
    const response = await app.inject(`/api/repositories/acme/widgets/merges/${number}/inventory`);
    strictEqual(response.statusCode, 404, number);
  }
});
