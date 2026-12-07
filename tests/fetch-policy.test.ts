import { ok } from 'node:assert/strict';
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
  ok(calls.some((call) => call.includes(' fetch ')));
  for (const call of calls) {
    ok(call.includes('-c protocol.allow=never'), call);
    ok(call.includes('-c core.hooksPath=/dev/null'), call);
  }
});
