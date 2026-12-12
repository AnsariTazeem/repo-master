import { ok, rejects, strictEqual } from 'node:assert/strict';
import { test } from 'node:test';
import { defaultGitTimeout, runGit } from '../src/server/git/run-git.ts';
import { createRevision } from './git-fixture.ts';

const guardTimeout = 60_000;

test('keeps the default Git timeout at 15 seconds', () => {
  strictEqual(defaultGitTimeout, 15_000);
});

test('honours a per-call timeout', async (context) => {
  const revision = createRevision({ 'a.txt': 'a\n' });
  context.after(revision.remove);
  strictEqual((await runGit(revision.dir, ['rev-parse', 'HEAD'], { timeout: 30_000 })).toString().trim(), revision.commit);
  await rejects(runGit(revision.dir, ['-c', 'alias.pause=!sleep 10', 'pause'], { timeout: 200 }), (error: { killed?: boolean; signal?: string }) => error.killed === true);
});

test('network commands receive the protocol, hook and prompt guards', async (context) => {
  const revision = createRevision({ 'a.txt': 'a\n' });
  context.after(revision.remove);
  const network = { remote: 'https://example.com/a/b.git' };
  const value = async (key: string) => (await runGit(revision.dir, ['config', '--get', key], { network, timeout: guardTimeout })).toString().trim();
  strictEqual(await value('protocol.allow'), 'never');
  strictEqual(await value('protocol.https.allow'), 'always');
  strictEqual(await value('core.hooksPath'), '/dev/null');
  await rejects(runGit(revision.dir, ['config', '--get', 'protocol.file.allow'], { network, timeout: guardTimeout }));
  strictEqual((await runGit(revision.dir, ['-c', 'alias.prompt=!echo $GIT_TERMINAL_PROMPT', 'prompt'], { network, timeout: guardTimeout })).toString().trim(), '0');
});

test('local remotes also enable the file transport and plain commands get no network guards', async (context) => {
  const revision = createRevision({ 'a.txt': 'a\n' });
  context.after(revision.remove);
  const local = (await runGit(revision.dir, ['config', '--get', 'protocol.file.allow'], { network: { remote: '/srv/a.git' }, timeout: guardTimeout })).toString().trim();
  strictEqual(local, 'always');
  await rejects(runGit(revision.dir, ['config', '--get', 'protocol.allow'], { timeout: guardTimeout }));
});

test('aborting the signal stops a running Git command and rejects with an abort error', async (context) => {
  const revision = createRevision({ 'a.txt': 'a\n' });
  context.after(revision.remove);
  const controller = new AbortController();
  const startedAt = Date.now();
  const running = runGit(revision.dir, ['-c', 'alias.pause=!exec sleep 31.5', 'pause'], { timeout: guardTimeout, signal: controller.signal });
  setTimeout(() => controller.abort(), 200);
  await rejects(running, (error: Error) => error.name === 'AbortError');
  ok(Date.now() - startedAt < 10_000, 'the command did not run to completion');
});

test('a Git command whose signal is already aborted is not started', async (context) => {
  const revision = createRevision({ 'a.txt': 'a\n' });
  context.after(revision.remove);
  await rejects(runGit(revision.dir, ['rev-parse', 'HEAD'], { signal: AbortSignal.abort() }), (error: Error) => error.name === 'AbortError');
});
