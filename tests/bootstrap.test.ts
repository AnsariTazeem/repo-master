import { deepStrictEqual, rejects, strictEqual } from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createApp } from '../src/server/app.ts';
import { readProcessDiagnostics } from '../src/server/http/process-diagnostics.ts';
import { inspectLandedChanges } from '../src/server/git/landed-changes.ts';

test('exposes a health endpoint', async (context) => {
  const app = createApp();
  context.after(() => app.close());

  const diagnostics=readProcessDiagnostics(app);
  const response = await app.inject('/api/health');
  strictEqual(response.statusCode, 200);
  deepStrictEqual(response.json(),{status:'ok'});
  const { routes, cache, ...health } = diagnostics;
  deepStrictEqual(routes, {});
  deepStrictEqual(cache, { mergeViews: { hits: 0, misses: 0, hitRate: null } });
  deepStrictEqual(health, { status: 'ok', github: { authenticated: false, remaining: null, resetAt: null }, sie: { creditsToday: 0, inputTokensToday: 0, outputTokensToday: 0, remaining: { inputTokens: 2_000_000, outputTokens: 200_000 } } });
});

test('reads only the pinned commit trees and preserves unusual filenames', async (context) => {
  const repository = mkdtempSync(join(tmpdir(), 'repo-master-git-'));
  context.after(() => rmSync(repository, { recursive: true, force: true }));
  const git = (...args: string[]) => execFileSync('git', ['-C', repository, ...args], { encoding: 'utf8', env: { ...process.env, GIT_CONFIG_COUNT: '0' } }).trim();
  const path = 'notes with\ta tab\nand newline.txt';

  git('init', '--quiet');
  git('config', 'user.name', 'Repo Master fixture');
  git('config', 'user.email', 'fixture@users.noreply.github.com');
  git('config', 'commit.gpgsign', 'false');
  git('config', 'core.hooksPath', '/dev/null');
  writeFileSync(join(repository, 'first.txt'), 'old');
  writeFileSync(join(repository, 'removed.txt'), 'remove this');
  git('add', '--all');
  git('commit', '--quiet', '-m', 'Before merge');
  const before = git('rev-parse', 'HEAD');

  writeFileSync(join(repository, 'first.txt'), 'new');
  writeFileSync(join(repository, path), 'landed');
  rmSync(join(repository, 'removed.txt'));
  git('add', '--all');
  git('commit', '--quiet', '-m', 'Landed merge');
  const landed = git('rev-parse', 'HEAD');

  writeFileSync(join(repository, 'only in worktree.txt'), 'uncommitted');

  deepStrictEqual(await inspectLandedChanges(repository, before, landed), {
    before,
    landed,
    files: [
      { status: 'M', path: 'first.txt' },
      { status: 'A', path },
      { status: 'D', path: 'removed.txt' },
    ],
  });
  deepStrictEqual((await inspectLandedChanges(repository, landed, landed)).files, []);
  await rejects(() => inspectLandedChanges(repository, 'HEAD', landed), /full lowercase Git commit IDs/);
  await rejects(() => inspectLandedChanges(repository, before, git('rev-parse', 'HEAD^{tree}')), /not a Git commit/);
});
