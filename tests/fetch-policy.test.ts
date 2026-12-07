import { ok, strictEqual, throws } from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { test } from 'node:test';
import { fetchCommits, prepareRepository } from '../src/server/git/fetch.ts';
import { createRevision } from './git-fixture.ts';

test('fetch commands receive the protocol and hook guards', async (context) => {
  const source = createRevision({ 'a.txt': 'a\n' });
  const work = mkdtempSync(join(tmpdir(), 'fetch-policy-'));
  context.after(() => {
    source.remove();
    rmSync(work, { recursive: true, force: true });
  });
  const realGit = execFileSync('which', ['git'], { encoding: 'utf8' }).trim();
  const log = join(work, 'calls.log');
  const shim = join(work, 'bin', 'git');
  execFileSync('mkdir', ['-p', join(work, 'bin')]);
  writeFileSync(shim, `#!/bin/sh\nprintf '%s\\n' "$*" >> '${log}'\nexec '${realGit}' "$@"\n`);
  chmodSync(shim, 0o755);

  const previous = process.env.PATH;
  process.env.PATH = `${join(work, 'bin')}${delimiter}${previous}`;
  context.after(() => {
    process.env.PATH = previous;
  });

  const path = join(work, 'repo.git');
  await prepareRepository(path, source.dir);
  await fetchCommits(path, source.dir, [{ revision: source.commit, ref: 'refs/heads/wanted' }], 1);

  const calls = readFileSync(log, 'utf8').trim().split('\n');
  const networkCalls = calls.filter((call) => call.includes(' fetch ') || (call.includes(' config ') && call.includes('remote.origin.url')) || call.includes(' init '));
  ok(networkCalls.some((call) => call.includes(' fetch ')));
  for (const call of networkCalls) {
    ok(call.includes('-c protocol.allow=never'), call);
    ok(call.includes('-c core.hooksPath=/dev/null'), call);
  }
});

test('fetch stores pinned commits and trees without file contents, and lazy fetching stays off', async (context) => {
  const source = createRevision({ 'readme.txt': 'hello\n', 'src/main.ts': 'export const x = 1;\n' });
  source.git('config', 'uploadpack.allowFilter', 'true');
  const work = mkdtempSync(join(tmpdir(), 'fetch-blobs-'));
  context.after(() => {
    source.remove();
    rmSync(work, { recursive: true, force: true });
  });

  const path = join(work, 'repo.git');
  await prepareRepository(path, source.dir);
  await fetchCommits(path, source.dir, [{ revision: source.commit, ref: 'refs/heads/wanted' }], 1);

  const env = { ...process.env, GIT_NO_LAZY_FETCH: '1', GIT_CONFIG_COUNT: '0' };
  const git = (...args: string[]) => execFileSync('git', ['-C', path, ...args], { encoding: 'utf8', env, stdio: 'pipe' }).trim();

  strictEqual(git('ls-tree', '-r', '--name-only', source.commit), 'readme.txt\nsrc/main.ts');
  const missing = git('rev-list', '--objects', '--missing=print', `${source.commit}^{tree}`).split('\n').filter((line) => line.startsWith('?'));
  strictEqual(missing.length, 2);
  throws(() => git('show', `${source.commit}:readme.txt`));
  strictEqual(git('rev-list', '--objects', '--missing=print', `${source.commit}^{tree}`).split('\n').filter((line) => line.startsWith('?')).length, 2);
});
