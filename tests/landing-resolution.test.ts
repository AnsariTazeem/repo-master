import { proveSubmittedBase } from '../src/server/repositories/submitted-base.ts';
import { rawCommitParents } from '../src/server/repositories/raw-parents.ts';
import { deepStrictEqual, rejects, strictEqual } from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { inspectLandedChanges } from '../src/server/git/landed-changes.ts';
import { fetchCommits, prepareRepository } from '../src/server/git/fetch.ts';
import { createGithubClient, type PullDetail } from '../src/server/repositories/github.ts';
import { firstParentLabel, orderedSequenceLabel, ImportFailure, resolveLanding, submittedPatchLabel } from '../src/server/repositories/landing.ts';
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
    if (key === 'squash') {
      deepStrictEqual(landing, { before: remote.pulls.squash.baseSha, landed: remote.pulls.squash.headSha, basis: 'submitted-patch', status: 'partial', label: submittedPatchLabel });
    } else if (key === 'singleCommit') {
      deepStrictEqual(landing, { before: remote.expected[key].before, landed: remote.expected[key].landed, status: 'ready', label: firstParentLabel });
    } else if (key === 'rebase') {
      deepStrictEqual(landing, { before: remote.expected.rebase.before, landed: remote.expected.rebase.landed, status: 'ready', label: orderedSequenceLabel });
    } else deepStrictEqual(landing, { ...remote.expected[key], status: 'ready' });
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
  await resolve('singleCommit');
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

test('raw parent survives a shallow boundary and the same approved pin comparison rejects a wrong response identity', async context => {
  const { remote, gitPath, resolve } = setup(context);
  const raw = await resolve('mergeCommit');
  const read = (...args: string[]) => execFileSync('git', ['-C', gitPath, ...args], { encoding: 'utf8', env: { ...process.env, GIT_CONFIG_COUNT: '0' } }).trim();
  strictEqual(read('log', '-1', '--format=%P', raw.landed), '');
  deepStrictEqual(await rawCommitParents(gitPath, raw.landed), [remote.expected.mergeCommit.before, remote.pulls.mergeCommit.headSha]);
  const github = createGithubClient({ fetch: mockGithubFetch(remote.routes('acme', 'widgets')).fetch });
  const detail = await github.pull('acme', 'widgets', 1);
  await rejects(() => resolveLanding({ github: { ...github, commit: async () => ({
    sha: remote.pulls.mergeCommit.baseSha, parents: [raw.before], subject: 'Wrong response',
  }) }, owner: 'acme', name: 'widgets', gitPath, remote: remote.path }, detail), /did not match/);
});

test('a stale second parent or unavailable hint cannot override real native first-parent evidence', async context => {
  const { remote, gitPath } = setup(context);
  await prepareRepository(gitPath, remote.path);
  const github = createGithubClient({ fetch: mockGithubFetch(remote.routes('acme', 'widgets')).fetch });
  const resolve = async (number: number, parents: string[]) => {
    const detail = await github.pull('acme', 'widgets', number);
    return resolveLanding({ github: { ...github, commit: async () => ({ sha: detail.mergeCommit!, parents, subject: 'stale' }) },
      owner: 'acme', name: 'widgets', gitPath, remote: remote.path }, detail);
  };
  const missing = 'f'.repeat(40);
  const a = await resolve(1, [missing, remote.pulls.mergeCommit.headSha]);
  strictEqual(a.before, remote.expected.mergeCommit.before);
  strictEqual(a.basis, 'merge-commit');
  deepStrictEqual((await inspectLandedChanges(gitPath, a.before, a.landed)).files.map(f => f.path), ['merged.txt']);
  const b = await resolve(6, [missing, remote.pulls.mergeCommit.headSha]);
  strictEqual(b.before, remote.expected.singleCommit.before);
  strictEqual(b.basis, undefined);
  strictEqual(b.label, firstParentLabel);
  const multi = await resolve(2, [missing, remote.pulls.mergeCommit.headSha]);
  strictEqual(multi.before, remote.pulls.squash.baseSha);
  strictEqual(multi.landed, remote.pulls.squash.headSha);
  strictEqual(multi.basis, 'submitted-patch');
  strictEqual(multi.status, 'partial');
  strictEqual(multi.label, submittedPatchLabel);
});

test('a true root is never ready even if upstream asserts parents', async context => {
  const { remote, gitPath } = setup(context);
  await prepareRepository(gitPath, remote.path);
  const github = createGithubClient({ fetch: mockGithubFetch(remote.routes('acme', 'widgets')).fetch });
  const detail = await github.pull('acme', 'widgets', 1);
  const root = remote.pulls.mergeCommit.baseSha;
  await rejects(() => resolveLanding({ github: { ...github, commit: async () => ({
    sha: root, parents: [detail.headSha, detail.headSha], subject: 'stale',
  }) }, owner: 'acme', name: 'widgets', gitPath, remote: remote.path }, { ...detail, mergeCommit: root }), /could not be verified/);
  deepStrictEqual(await rawCommitParents(gitPath, root), []);
  await rejects(() => rawCommitParents(gitPath, root.slice(0, 7)));
  await rejects(() => rawCommitParents(gitPath, 'f'.repeat(40)));
});

test('oversized commit messages and unavailable true parents cannot publish a range', async context => {
  const { remote, gitPath } = setup(context);
  await prepareRepository(gitPath, remote.path);
  const github = createGithubClient({ fetch: mockGithubFetch(remote.routes('acme', 'widgets')).fetch });
  const detail = await github.pull('acme', 'widgets', 1);
  const tree = remote.git('rev-parse', remote.expected.mergeCommit.landed + '^{tree}');
  const local = (input: string) => execFileSync('git', ['-C', gitPath, 'hash-object', '-w', '-t', 'commit', '--stdin'], {
    input, encoding: 'utf8', env: { ...process.env, GIT_CONFIG_COUNT: '0' },
  }).trim();
  const required = 'e'.repeat(40);
  const content = `tree ${tree}\nparent ${required}\nauthor Fixture <fixture@example.invalid> 1 +0000\ncommitter Fixture <fixture@example.invalid> 1 +0000\n\n`;
  const large = local(content + 'x'.repeat(1024 * 1024));
  await rejects(() => rawCommitParents(gitPath, large), /could not be verified/);
  const dangling = local(content + 'landed\n');
  deepStrictEqual(await rawCommitParents(gitPath, dangling), [required]);
  // The stale advertised before exists upstream. It cannot rescue the missing real parent.
  await rejects(() => resolveLanding({ github: { ...github, commit: async () => ({
    sha: dangling, parents: [detail.baseSha, detail.headSha], subject: 'stale',
  }) }, owner: 'acme', name: 'widgets', gitPath, remote: remote.path }, { ...detail, commits: 1, mergeCommit: dangling }),
    (error: unknown) => error instanceof ImportFailure && error.retryable);
});

test('two unrelated submitted objects with the same subjects cannot certify the whole PR', async context => {
  const { remote, gitPath } = setup(context);
  await prepareRepository(gitPath, remote.path);
  const github = createGithubClient({ fetch: mockGithubFetch(remote.routes('acme', 'widgets')).fetch });
  const detail = await github.pull('acme', 'widgets', 3);
  const actual = await github.pullCommits('acme', 'widgets', 3);
  const submitted = { ...detail, baseSha: remote.pulls.mergeCommit.baseSha, headSha: remote.pulls.mergeCommit.headSha };
  const result = await resolveLanding({ github: { ...github, pullCommits: async () => actual.map((c, i) => ({ ...c, sha: String(1 + i).repeat(40) })) },
    owner: 'acme', name: 'widgets', gitPath, remote: remote.path }, submitted);
  strictEqual(result.status, 'partial');
  strictEqual(result.basis, 'submitted-patch');
  strictEqual(result.label, submittedPatchLabel);
  strictEqual(result.landed, submitted.headSha);
  strictEqual(result.before, submitted.baseSha);
  deepStrictEqual((await inspectLandedChanges(gitPath, result.before, result.landed)).files.map(f => f.path), ['merged.txt']);
});

test('a native one-step comparison with neither submitted pin is unavailable, not a partial patch', async context => {
  const { remote, gitPath } = setup(context);
  await prepareRepository(gitPath, remote.path);
  const github = createGithubClient({ fetch: mockGithubFetch(remote.routes('acme', 'widgets')).fetch });
  const landed = remote.expected.squash.landed;
  await rejects(() => resolveLanding({ github: { ...github, commit: async () => ({ sha: landed,
    parents: [remote.expected.squash.before, remote.pulls.mergeCommit.headSha], subject: 'inconsistent' }) },
    owner: 'acme', name: 'widgets', gitPath, remote: remote.path }, { number: 11, mergedAt: '2026-01-01', mergeCommitSha: landed }),
    (error: unknown) => error instanceof ImportFailure && !error.retryable && /submitted comparison is unavailable/.test(error.message));
});

test('submitted patch excludes base-only changes when the target branch has advanced', async context => {
  const { remote, gitPath, resolve } = setup(context);
  const pull = remote.pulls.noMergeCommit;
  const twoDot = remote.git('diff', '--name-only', pull.baseSha, pull.headSha).split('\n');
  strictEqual(twoDot.includes('mainline.txt'), true);
  const actualBase = remote.git('merge-base', '--all', pull.baseSha, pull.headSha);
  strictEqual(actualBase, remote.expected.noMergeCommit.before);
  strictEqual(actualBase !== pull.baseSha, true);
  const result = await resolve('noMergeCommit');
  strictEqual(result.status, 'partial');
  strictEqual(result.basis, 'submitted-patch');
  strictEqual(result.before, actualBase);
  strictEqual(result.landed, pull.headSha);
  deepStrictEqual((await inspectLandedChanges(gitPath, result.before, result.landed)).files.map(f => f.path), ['merged.txt']);
  strictEqual(await proveSubmittedBase(gitPath, pull.baseSha, pull.headSha), actualBase);
});

async function localDag(context: { after(fn: () => void): void }) {
  const { remote, gitPath } = setup(context);
  await prepareRepository(gitPath, remote.path);
  const tree = remote.git('rev-parse', remote.expected.mergeCommit.landed + '^{tree}');
  const git = (...args: string[]) => execFileSync('git', ['-C', gitPath, ...args], {
    encoding: 'utf8', env: { ...process.env, GIT_CONFIG_COUNT: '0' },
  }).trim();
  const commit = (message: string, parents: string[] = []) => execFileSync('git', ['-C', gitPath, 'hash-object', '-w', '-t', 'commit', '--stdin'], {
    input: `tree ${tree}\n${parents.map(id => 'parent ' + id + '\n').join('')}author Fixture <fixture@example.invalid> 1 +0000\ncommitter Fixture <fixture@example.invalid> 1 +0000\n\n${message}\n`,
    encoding: 'utf8', env: { ...process.env, GIT_CONFIG_COUNT: '0' },
  }).trim();
  return { remote, gitPath, git, commit };
}

test('multiple merge bases and a false unique candidate from shallow ancestry are refused', async context => {
  const { gitPath, git, commit } = await localDag(context);
  const fork = commit('fork'), a = commit('a',[fork]), b = commit('b',[fork]);
  const left = commit('left',[a,b]), right = commit('right',[b,a]);
  deepStrictEqual(git('merge-base','--all',left,right).split('\n').sort(), [a,b].sort());
  strictEqual(await proveSubmittedBase(gitPath,left,right), undefined);
  const hidden = commit('hidden',[b]), later = commit('later',[a,hidden]);
  writeFileSync(join(gitPath,'shallow'), hidden + '\n');
  strictEqual(git('merge-base','--all',left,later), a);
  strictEqual(await proveSubmittedBase(gitPath,left,later), undefined);
  // An independently proven ancestor is sufficient even with an unrelated open arm.
  strictEqual(await proveSubmittedBase(gitPath,a,later), a);
});

test('a failed ancestry fetch keeps the submitted range unavailable, never a two-tip patch', async context => {
  const { remote, gitPath, commit } = await localDag(context);
  const base = commit('base',['e'.repeat(40)]), head = commit('head',['f'.repeat(40)]);
  writeFileSync(join(gitPath,'shallow'), base + '\n' + head + '\n');
  const github = createGithubClient({ fetch: mockGithubFetch(remote.routes('acme','widgets')).fetch });
  const detail = await github.pull('acme','widgets',5);
  await rejects(() => resolveLanding({ github, owner: 'acme', name: 'widgets', gitPath, remote: remote.path },
    { ...detail, mergeCommit: undefined, baseSha: base, headSha: head }),
    (error: unknown) => error instanceof ImportFailure && error.retryable && /submitted comparison could not be fetched/.test(error.message));
});

test('a transient ancestry fetch failure can recover the true submitted patch on a later attempt', async context => {
  const { remote, gitPath, git } = await localDag(context);
  const github = createGithubClient({ fetch: mockGithubFetch(remote.routes('acme', 'widgets')).fetch });
  const detail = await github.pull('acme', 'widgets', remote.pulls.noMergeCommit.number);
  await fetchCommits(gitPath, remote.path, [
    { revision: detail.baseSha, ref: 'refs/fixture/base' }, { revision: detail.headSha, ref: 'refs/fixture/head' },
  ], 1);
  const absent = join(gitPath, 'offline-remote');
  git('config', 'remote.origin.url', absent);
  await rejects(() => resolveLanding({ github, owner: 'acme', name: 'widgets', gitPath, remote: absent }, detail),
    (error: unknown) => error instanceof ImportFailure && error.retryable && /submitted comparison could not be fetched/.test(error.message));
  git('config', 'remote.origin.url', remote.path);
  const recovered = await resolveLanding({ github, owner: 'acme', name: 'widgets', gitPath, remote: remote.path }, detail);
  deepStrictEqual(recovered, { ...remote.expected.noMergeCommit, status: 'partial', label: submittedPatchLabel });
  deepStrictEqual((await inspectLandedChanges(gitPath, recovered.before, recovered.landed)).files.map(file => file.path), ['merged.txt']);
});

test('successfully fetched tips with no common ancestor remain unavailable without automatic retries', async context => {
  const { remote, gitPath, git } = await localDag(context);
  const github = createGithubClient({ fetch: mockGithubFetch(remote.routes('acme', 'widgets')).fetch });
  const detail = await github.pull('acme', 'widgets', remote.pulls.noMergeCommit.number);
  const tree = remote.git('rev-parse', detail.baseSha + '^{tree}');
  const base = remote.git('commit-tree', tree, '-m', 'independent base root');
  const head = remote.git('commit-tree', tree, '-m', 'independent head root');
  remote.git('update-ref', 'refs/heads/independent-base', base);
  remote.git('update-ref', 'refs/heads/independent-head', head);
  await rejects(() => resolveLanding({ github, owner: 'acme', name: 'widgets', gitPath, remote: remote.path },
    { ...detail, baseSha: base, headSha: head }),
    (error: unknown) => error instanceof ImportFailure && !error.retryable && /common ancestor could not be verified/.test(error.message));
  strictEqual(git('cat-file', '-t', base), 'commit');
  strictEqual(git('cat-file', '-t', head), 'commit');
});
