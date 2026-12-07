import { deepStrictEqual, ok, strictEqual } from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { createApp } from '../src/server/app.ts';
import { createGithubClient } from '../src/server/imports/github.ts';
import { createImporter } from '../src/server/imports/importer.ts';
import { localRepositoryPath } from '../src/server/merges/inventory.ts';
import { openStore } from '../src/server/store/store.ts';
import { createLandingRemote } from './support/landing-fixture.ts';
import { mockGithubFetch } from './support/mock-github.ts';

const env = { ...process.env, GIT_CONFIG_COUNT: '0', GIT_NO_LAZY_FETCH: '1' };
const gitIn = (dir: string, ...args: string[]) => execFileSync('git', ['-C', dir, ...args], { encoding: 'utf8', env }).trim();
const listing = '/repos/acme/widgets/pulls?state=closed&base=main&sort=updated&direction=desc&per_page=100&page=1';
const identity = { name: 'widgets', default_branch: 'main', owner: { login: 'acme' } };

/** A source repository with a TypeScript helper, a component that uses it, and one squash-merged change. */
function createTypeScriptRemote(context: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'repo-master-ts-remote-'));
  context.after(() => rmSync(dir, { recursive: true, force: true }));
  const git = (...args: string[]) => gitIn(dir, ...args);
  git('init', '--quiet', '--initial-branch=main');
  for (const [key, value] of [
    ['user.name', 'Fixture'],
    ['user.email', 'fixture@example.invalid'],
    ['commit.gpgsign', 'false'],
    ['uploadpack.allowAnySHA1InWant', 'true'],
    ['uploadpack.allowFilter', 'true'],
  ]) git('config', key, value);
  const commit = (files: Record<string, string>, subject: string) => {
    for (const [path, content] of Object.entries(files)) {
      mkdirSync(dirname(join(dir, path)), { recursive: true });
      writeFileSync(join(dir, path), content);
    }
    git('add', '--all');
    git('commit', '--quiet', '-m', subject);
    return git('rev-parse', 'HEAD');
  };
  const util = 'export function helper() {\n  return 1;\n}\n';
  const before = commit(
    { 'lib/util.ts': util, 'ui/card.ts': "import { helper } from '../lib/util';\nexport function card() {\n  return helper();\n}\n" },
    'Initial commit',
  );
  const landed = commit({ 'lib/util.ts': util.replace('return 1;', 'return 2;') }, 'Change helper (#1)');
  const routes: Record<string, unknown> = {
    '/repos/acme/widgets': identity,
    [listing]: [{ number: 1, merged_at: '2026-03-01T00:00:00Z', merge_commit_sha: landed, base: { sha: before }, head: { sha: landed } }],
    '/repos/acme/widgets/pulls/1': {
      html_url: 'https://github.com/acme/widgets/pull/1',
      merged_at: '2026-03-01T00:00:00Z',
      commits: 1,
      merge_commit_sha: landed,
      base: { sha: before },
      head: { sha: landed },
    },
    [`/repos/acme/widgets/commits/${landed}`]: { sha: landed, parents: [{ sha: before }], commit: { message: 'Change helper (#1)' } },
  };
  return { dir, before, landed, routes };
}

function workspace(context: TestContext) {
  const work = mkdtempSync(join(tmpdir(), 'repo-master-analysis-'));
  const store = openStore(':memory:', []);
  context.after(() => {
    store.close();
    rmSync(work, { recursive: true, force: true });
  });
  return { work, store };
}

const missingObjects = (path: string, ...commits: string[]) =>
  gitIn(path, 'rev-list', '--objects', '--missing=print', ...commits)
    .split('\n')
    .filter((line) => line.startsWith('?'));

const partialConfig = (path: string) =>
  ['remote.origin.promisor', 'remote.origin.partialclonefilter', 'extensions.partialclone'].filter((key) => {
    try {
      gitIn(path, 'config', '--get', key);
      return true;
    } catch {
      return false;
    }
  });

test('an imported merge has an overview and an impact report with a dependent', async (context) => {
  const remote = createTypeScriptRemote(context);
  const { work, store } = workspace(context);
  const github = createGithubClient({ fetch: mockGithubFetch(remote.routes).fetch });
  const importer = createImporter({ store, github, gitRoot: work, remoteUrl: () => remote.dir });
  store.enqueueImport({ owner: 'acme', name: 'widgets', defaultBranch: 'main' }, Date.now());
  await importer.drain();

  const app = createApp({ store, gitRoot: work, graph: store.graph });
  context.after(() => app.close());
  const base = '/api/repositories/acme/widgets/merges/1';

  const overview = (await app.inject(`${base}/overview`)).json();
  strictEqual(overview.state, 'available');
  const impact = (await app.inject(`${base}/impact`)).json();
  strictEqual(impact.state, 'available');
  const helper = impact.findings.find((finding: { changed: { id: string } }) => finding.changed.id === 'symbol:lib/util.ts#helper');
  ok(helper, 'the changed helper is reported');
  deepStrictEqual(helper.dependents.map((item: { node: { name: string } }) => item.node.name), ['card']);
});

test('the import leaves no promisor remote or blob filter and both pinned commits have their blobs', async (context) => {
  const remote = createTypeScriptRemote(context);
  const { work, store } = workspace(context);
  const github = createGithubClient({ fetch: mockGithubFetch(remote.routes).fetch });
  const importer = createImporter({ store, github, gitRoot: work, remoteUrl: () => remote.dir });
  store.enqueueImport({ owner: 'acme', name: 'widgets', defaultBranch: 'main' }, Date.now());
  await importer.drain();

  const path = localRepositoryPath(work, { owner: 'acme', name: 'widgets' });
  deepStrictEqual(partialConfig(path), []);
  deepStrictEqual(missingObjects(path, remote.before, remote.landed), []);
  strictEqual(gitIn(path, 'show', `${remote.before}:lib/util.ts`).includes('return 1;'), true);
  strictEqual(gitIn(path, 'show', `${remote.landed}:lib/util.ts`).includes('return 2;'), true);
});

test('a repository imported as a partial clone is repaired on refresh', async (context) => {
  const remote = createTypeScriptRemote(context);
  const { work, store } = workspace(context);
  const github = createGithubClient({ fetch: mockGithubFetch(remote.routes).fetch });
  const importer = createImporter({ store, github, gitRoot: work, remoteUrl: () => remote.dir });

  // Recreate what an earlier import left behind: pinned commits without blobs and a promisor remote.
  const path = localRepositoryPath(work, { owner: 'acme', name: 'widgets' });
  mkdirSync(path, { recursive: true });
  gitIn(path, 'init', '--quiet', '--bare');
  gitIn(path, 'config', 'remote.origin.url', remote.dir);
  gitIn(path, '-c', 'protocol.file.allow=always', 'fetch', '--quiet', '--no-tags', '--depth=1', '--filter=blob:none', 'origin',
    `${remote.landed}:refs/imports/pull-1/landed`, `${remote.before}:refs/imports/pull-1/before`);
  ok(partialConfig(path).length > 0);
  ok(missingObjects(path, remote.before, remote.landed).length > 0);

  const { repositoryId } = store.enqueueImport({ owner: 'acme', name: 'widgets', defaultBranch: 'main' }, Date.now());
  store.saveMerge(repositoryId, {
    number: 1,
    url: 'https://github.com/acme/widgets/pull/1',
    before: remote.before,
    landed: remote.landed,
    basis: 'squash',
    status: 'ready',
  });
  await importer.drain();

  deepStrictEqual(partialConfig(path), []);
  deepStrictEqual(missingObjects(path, remote.before, remote.landed), []);
  const app = createApp({ store, gitRoot: work, graph: store.graph });
  context.after(() => app.close());
  strictEqual((await app.inject('/api/repositories/acme/widgets/merges/1/overview')).json().state, 'available');
});

test('a rate limit keeps the merges queued with the reset time, then the retry imports them', async (context) => {
  const landing = createLandingRemote();
  const { work, store } = workspace(context);
  context.after(() => landing.cleanup());
  const routes: Record<string, unknown> = {
    '/repos/acme/widgets': identity,
    [listing]: Object.values(landing.pulls).map((pull) => ({ number: pull.number, merged_at: `2026-02-0${pull.number}T00:00:00Z` })),
    ...landing.routes('acme', 'widgets'),
  };
  const mock = mockGithubFetch(routes);
  const resetSeconds = Math.floor(Date.now() / 1000) + 3600;
  let limited = false;
  const fetchWithLimit = (async (input: string | URL | Request, init?: RequestInit) => {
    if (!limited && /\/pulls\/\d+$/.test(new URL(String(input)).pathname)) {
      limited = true;
      return new Response('{}', { status: 403, headers: { 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': String(resetSeconds) } });
    }
    return mock.fetch(input, init);
  }) as typeof fetch;
  const clock = { value: Date.now() };
  const importer = createImporter({
    store,
    github: createGithubClient({ fetch: fetchWithLimit, token: 'secret-token' }),
    gitRoot: work,
    remoteUrl: () => landing.path,
    now: () => clock.value,
  });
  store.enqueueImport({ owner: 'acme', name: 'widgets', defaultBranch: 'main' }, clock.value);

  await importer.runOnce();
  const waiting = store.repositories()[0];
  strictEqual(waiting.merges.length, 6);
  const resetIso = new Date(resetSeconds * 1000).toISOString();
  for (const merge of waiting.merges) {
    strictEqual(merge.status, 'queued');
    ok(merge.reason?.includes(resetIso), merge.reason);
    ok(!merge.reason?.includes('secret-token'));
  }
  strictEqual(waiting.status, 'queued');
  strictEqual(await importer.runOnce(), false);

  clock.value = resetSeconds * 1000;
  await importer.drain();
  const finished = store.repositories()[0];
  deepStrictEqual(
    finished.merges.map((merge) => merge.status),
    ['ready', 'ready', 'ready', 'partial', 'partial', 'ready'],
  );
  strictEqual(finished.merges.some((merge) => merge.reason), false);
});

test('listed pull fields avoid a per-pull request when the landing is clear', async (context) => {
  const landing = createLandingRemote();
  const { work, store } = workspace(context);
  context.after(() => landing.cleanup());
  const routes: Record<string, unknown> = {
    '/repos/acme/widgets': identity,
    [listing]: [
      {
        number: landing.pulls.mergeCommit.number,
        merged_at: '2026-02-01T00:00:00Z',
        merge_commit_sha: landing.pulls.mergeCommit.mergeCommit,
        base: { sha: landing.pulls.mergeCommit.baseSha },
        head: { sha: landing.pulls.mergeCommit.headSha },
      },
      {
        number: landing.pulls.noMergeCommit.number,
        merged_at: '2026-02-05T00:00:00Z',
        merge_commit_sha: null,
        base: { sha: landing.pulls.noMergeCommit.baseSha },
        head: { sha: landing.pulls.noMergeCommit.headSha },
      },
    ],
    ...landing.routes('acme', 'widgets'),
  };
  const { fetch, calls } = mockGithubFetch(routes);
  const importer = createImporter({ store, github: createGithubClient({ fetch }), gitRoot: work, remoteUrl: () => landing.path });
  store.enqueueImport({ owner: 'acme', name: 'widgets', defaultBranch: 'main' }, Date.now());
  await importer.drain();

  const perPull = calls.filter((call) => /\/pulls\/\d+$/.test(call.url)).map((call) => call.url);
  deepStrictEqual(perPull, ['/repos/acme/widgets/pulls/5']);
  deepStrictEqual(
    store.repositories()[0].merges.map((merge) => [merge.number, merge.basis, merge.status]),
    [
      [1, 'merge-commit', 'ready'],
      [5, 'submitted-patch', 'partial'],
    ],
  );
});
