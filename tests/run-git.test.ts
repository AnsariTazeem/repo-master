import { rejects, strictEqual } from 'node:assert/strict';
import { test } from 'node:test';
import { defaultGitTimeout, runGit } from '../src/server/git/run-git.ts';
import { createRevision } from './git-fixture.ts';

test('keeps the default Git timeout at 15 seconds', () => {
  strictEqual(defaultGitTimeout, 15_000);
});

test('honours a per-call timeout', async (context) => {
  const revision = createRevision({ 'a.txt': 'a\n' });
  context.after(revision.remove);
  strictEqual((await runGit(revision.dir, ['rev-parse', 'HEAD'], { timeout: 30_000 })).toString().trim(), revision.commit);
  await rejects(runGit(revision.dir, ['-c', 'alias.pause=!sleep 10', 'pause'], { timeout: 200 }), (error: { killed?: boolean; signal?: string }) => error.killed === true);
});
