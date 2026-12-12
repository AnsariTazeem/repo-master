import { deepStrictEqual, rejects, strictEqual } from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { inspectLandedChanges } from '../src/server/git/landed-changes.ts';
import { prepareRepository } from '../src/server/git/fetch.ts';
import { createGithubClient, type PullDetail } from '../src/server/repositories/github.ts';
import { ImportFailure, resolveLanding, submittedPatchLabel } from '../src/server/repositories/landing.ts';
import { createLandingRemote } from './support/landing-fixture.ts';
import { mockGithubFetch } from './support/mock-github.ts';

function setup(context: { after(fn: () => void): void }) {
  const remote = createLandingRemote();
  const work = mkdtempSync(join(tmpdir(), 'repo-master-local-'));
  context.after(() => {
    remote.cleanup();
    rmSync(work, { recursive: true, force: true });
  });
  const github = createGithubClient({ fetch: mockGithubFetch(remote.routes('acme', 'widgets')).fetch });
  const gitPath = join(work, 'acme', 'widgets.git');
  const resolve = async (key: keyof typeof remote.pulls) => {
    await prepareRepository(gitPath, remote.path);
    const detail: PullDetail = await github.pull('acme', 'widgets', remote.pulls[key].number);
    return resolveLanding({ github, owner: 'acme', name: 'widgets', gitPath, remote: remote.path }, detail);
  };
  return { remote, gitPath, resolve };
}

for (const key of ['mergeCommit', 'squash', 'singleCommit', 'rebase'] as const) {
  test(`resolves a ${key} landing from provider data and local Git`, async (context) => {
    const { remote, gitPath, resolve } = setup(context);
    const landing = await resolve(key);
    deepStrictEqual(landing, { ...remote.expected[key], status: 'ready' });
    const { files } = await inspectLandedChanges(gitPath, landing.before, landing.landed);
    deepStrictEqual(files.map((file) => file.path), remote.pulls[key].files);
  });
}

for (const key of ['ambiguous', 'noMergeCommit'] as const) {
  test(`labels the submitted patch when the ${key} range cannot be proven`, async (context) => {
    const { remote, gitPath, resolve } = setup(context);
    const landing = await resolve(key);
    deepStrictEqual(landing, { ...remote.expected[key], status: 'partial', label: submittedPatchLabel });
    const { files } = await inspectLandedChanges(gitPath, landing.before, landing.landed);
    strictEqual(files.length > 0, true);
  });
}

test('keeps unrelated later commits out of the rebased range', async (context) => {
  const { gitPath, resolve } = setup(context);
  const landing = await resolve('rebase');
  const { files } = await inspectLandedChanges(gitPath, landing.before, landing.landed);
  strictEqual(files.some((file) => file.path === 'unrelated.txt'), false);
});

test('fetches only the needed commits', async (context) => {
  const { remote, gitPath, resolve } = setup(context);
  await resolve('squash');
  const count = execFileSync('git', ['-C', gitPath, 'rev-list', '--all', '--count'], { encoding: 'utf8', env: { ...process.env, GIT_CONFIG_COUNT: '0' } }).trim();
  // The commits of the pull request's own branch are kept, not the whole history.
  strictEqual(Number(count) <= 5, true);
  strictEqual(Number(remote.git('rev-list', '--all', '--count')) > Number(count), true);
});

test('reports a retryable failure when the commits cannot be fetched', async (context) => {
  const { remote, gitPath } = setup(context);
  const github = createGithubClient({ fetch: mockGithubFetch(remote.routes('acme', 'widgets')).fetch });
  await prepareRepository(gitPath, '/nonexistent/remote');
  const detail = await github.pull('acme', 'widgets', remote.pulls.squash.number);
  await rejects(
    () => resolveLanding({ github, owner: 'acme', name: 'widgets', gitPath, remote: '/nonexistent/remote' }, detail),
    (error: unknown) => error instanceof ImportFailure && error.retryable && /could not be fetched/.test(error.message),
  );
});
