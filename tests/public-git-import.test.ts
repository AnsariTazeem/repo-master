import { deepStrictEqual, match, rejects, strictEqual } from 'node:assert/strict';
import { cp, mkdtemp, mkdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { fetchBlobs } from '../src/server/git/blob-fetch.ts';
import { createBloblessCopy, createSourceRepository, gitIn, missingBlobs } from './support/blobless-repo.ts';
import { fetchBranchHead, fetchCommits, prepareRepository } from '../src/server/git/fetch.ts';
import { isRegisteredLocalCheckout, publicGitConfig, publicGitEnv, publicGitOrigin, verifyPublicGitCheckout } from '../src/server/git/public-fetch-policy.ts';
import { runGit } from '../src/server/git/run-git.ts';

async function setup(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), 'public-git-import-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const path = join(root, 'Acme', 'Example.git');
  const remote = 'https://github.com/Acme/Example.git';
  return { root, path, remote };
}

test('public import initializes a sealed bare checkout; normal generated legacy configs still verify', async t => {
  const { path, remote } = await setup(t);
  await prepareRepository(path, remote);
  strictEqual(isRegisteredLocalCheckout(path), false);
  strictEqual(publicGitOrigin(path), remote);
  strictEqual(await readFile(join(path, 'config'), 'utf8'), publicGitConfig(remote));
  await prepareRepository(path, remote);
  for (const version of [0, 1]) for (const promisor of [false, true]) {
    await writeFile(join(path, 'config'), publicGitConfig(remote, version, promisor));
    await verifyPublicGitCheckout(path, remote);
  }
});

test('normal public Git runs with no user config, identity, redirects, headers, helpers, or ambient proxy', async t => {
  const { root, path, remote } = await setup(t);
  const val = async (key: string) => (await runGit(path, ['config', '--get', key], { publicNetwork: true })).toString().trim();
  const ignored = join(root, 'ambient.gitconfig');
  await writeFile(ignored, '[unrelated]\n\tvalue = ambient\n');
  const before = process.env.GIT_CONFIG_GLOBAL;
  process.env.GIT_CONFIG_GLOBAL = ignored;
  t.after(() => { if (before === undefined) delete process.env.GIT_CONFIG_GLOBAL; else process.env.GIT_CONFIG_GLOBAL = before; });
  await prepareRepository(path, remote);
  await rejects(val('unrelated.value'));
  strictEqual(await val('http.followRedirects'), 'false');
  strictEqual(await val('credential.helper'), '');
  strictEqual(await val('http.extraHeader'), '');
  strictEqual(await val('http.proxy'), '');
  strictEqual(await val('protocol.file.allow'), 'never');
  deepStrictEqual([publicGitEnv.HOME, publicGitEnv.XDG_CONFIG_HOME, publicGitEnv.GIT_ALLOW_PROTOCOL], ['/dev/null', '/dev/null', 'https']);
  for (const key of ['HTTP_PROXY','HTTPS_PROXY','ALL_PROXY','GH_TOKEN','GIT_CONFIG_KEY_0','GIT_EXEC_PATH','GIT_DIR','SSH_AUTH_SOCK']) {
    strictEqual(Object.hasOwn(publicGitEnv, key), false);
  }
});

test('public import rejects a different or noncanonical network origin without initiating a transfer', async t => {
  const { root, path, remote } = await setup(t);
  for (const input of ['http://github.com/Acme/Example.git', 'https://example.invalid/Acme/Example.git',
    'https://user@github.com/Acme/Example.git', remote + '?ref=a', remote + '#x', 'https://github.com/Other/Example.git']) {
    await rejects(prepareRepository(path, input), /could not be verified/);
  }
  await mkdir(join(root, 'Acme'), { recursive: true });
  await symlink(root, path);
  await rejects(prepareRepository(path, remote), /could not be verified/);
});

test('existing unknown config is not rewritten or trusted by branch or pinned fetch', async t => {
  const { path, remote } = await setup(t);
  await prepareRepository(path, remote);
  const config = join(path, 'config');
  const original = await readFile(config, 'utf8');
  const custom = original + '[unrelated]\n\tnote = custom\n';
  await writeFile(config, custom);
  await rejects(prepareRepository(path, remote), /could not be verified/);
  await rejects(fetchBranchHead(path, remote, 'main'), /could not be verified/);
  await rejects(fetchCommits(path, remote, [{ revision: 'a'.repeat(40), ref: 'refs/imports/test' }], 1), /could not be verified/);
  strictEqual(await readFile(config, 'utf8'), custom);
  await writeFile(config, original);
  await writeFile(join(path, 'commondir'), '../elsewhere\n');
  await rejects(verifyPublicGitCheckout(path, remote), /could not be verified/);
  match(publicGitOrigin(path), /^https:\/\/github\.com\//);
});

test('cold checkout never inherits local-fixture permission or trusts the configured origin for missing content', async t => {
  const { root, remote } = await setup(t);
  const ownerPath = join(root, '.public-imports', '69a24bb1-985c-42fb-ad4a-42b9aa93acda', 'Acme');
  const path = join(ownerPath, 'Example.git');
  const source = createSourceRepository();
  t.after(source.remove);
  const commit = source.commit({ 'file.ts': 'export const value = 1;\n' }, 'Add source');
  const partial = createBloblessCopy(source.dir, [commit]);
  t.after(partial.remove);
  await mkdir(ownerPath, { recursive: true });
  await cp(partial.path, path, { recursive: true });
  strictEqual(isRegisteredLocalCheckout(path), false);
  strictEqual(publicGitOrigin(path), remote);
  const before = missingBlobs(path, commit);
  strictEqual(before.length, 1);
  const report = await fetchBlobs(path, [{ commit, path: 'file.ts' }]);
  strictEqual(report.fetched, 0);
  strictEqual(report.skipped[0]?.reason, 'unavailable');
  deepStrictEqual(missingBlobs(path, commit), before);
  // Exact configuration produced by a normal bare partial fetch, now bound to its expected public address.
  gitIn(path, 'config', 'remote.origin.url', remote);
  await verifyPublicGitCheckout(path, remote);
});
