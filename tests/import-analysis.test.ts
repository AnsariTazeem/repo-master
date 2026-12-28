import { deepStrictEqual, ok, strictEqual, throws } from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { createApp } from '../src/server/app.ts';
import { createGithubClient } from '../src/server/repositories/github.ts';
import { createRateBudget } from '../src/server/repositories/rate-budget.ts';
import { createImporter } from '../src/server/jobs/importer.ts';
import { localRepositoryPath } from '../src/server/merges/inventory.ts';
import { openStore } from '../src/server/store/store.ts';
import { createLandingRemote } from './support/landing-fixture.ts';
import { mockGithubFetch } from './support/mock-github.ts';

const env = { ...process.env, GIT_CONFIG_COUNT: '0', GIT_NO_LAZY_FETCH: '1' };
const gitIn = (dir: string, ...args: string[]) => execFileSync('git', ['-C', dir, ...args], { encoding: 'utf8', env }).trim();
const listing = '/repos/acme/widgets/pulls?state=closed&base=main&sort=updated&direction=desc&per_page=10&page=1';
const identity = { name: 'widgets', private: false, default_branch: 'main', owner: { login: 'acme' } };

/** A source repository with a TypeScript helper, a component that uses it, and one squash-merged change. */
function createTypeScriptRemote(context: TestContext, extra: Record<string, string> = {}) {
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
    { ...extra, 'lib/util.ts': util, 'ui/card.ts': "import { helper } from '../lib/util';\nexport function card() {\n  return helper();\n}\n" },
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

test('the import stores pinned commits without file contents and opening a merge fetches what it reads', async (context) => {
  const remote = createTypeScriptRemote(context);
  const { work, store } = workspace(context);
  const github = createGithubClient({ fetch: mockGithubFetch(remote.routes).fetch });
  const importer = createImporter({ store, github, gitRoot: work, remoteUrl: () => remote.dir });
  store.enqueueImport({ owner: 'acme', name: 'widgets', defaultBranch: 'main' }, Date.now());
  await importer.drain();

  const path = localRepositoryPath(work, { owner: 'acme', name: 'widgets' });
  strictEqual(missingObjects(path, remote.before, remote.landed).length, 3);

  const app = createApp({ store, gitRoot: work, graph: store.graph });
  context.after(() => app.close());
  strictEqual((await app.inject('/api/repositories/acme/widgets/merges/1/overview')).json().state, 'available');
  deepStrictEqual(missingObjects(path, remote.before, remote.landed), []);
  strictEqual(gitIn(path, 'show', `${remote.before}:lib/util.ts`).includes('return 1;'), true);
  strictEqual(gitIn(path, 'show', `${remote.landed}:lib/util.ts`).includes('return 2;'), true);
});

/** Total size of the file contents stored locally for the given commits. */
function storedBytes(path: string, ...commits: string[]) {
  const missing = new Set(missingObjects(path, ...commits).map((line) => line.slice(1)));
  const ids = new Set(
    commits.flatMap((commit) =>
      gitIn(path, 'ls-tree', '-r', commit).split('\n').map((line) => line.split('\t')[0].split(' ')[2]),
    ),
  );
  return [...ids].filter((id) => !missing.has(id)).reduce((total, id) => total + Number(gitIn(path, 'cat-file', '-s', id)), 0);
}

test('opening a merge in a large repository fetches its changed files and searched sources within their byte limits', async (context) => {
  const nearby = Object.fromEntries(
    Array.from({ length: 24 }, (_, index) => [`lib/module-${String(index).padStart(2, '0')}.ts`, `export const value${index} = '${'x'.repeat(30_000)}';\n`]),
  );
  const unrelated = Object.fromEntries(Array.from({ length: 8 }, (_, index) => [`media/asset-${index}.txt`, `${index}`.repeat(200_000)]));
  const remote = createTypeScriptRemote(context, { ...nearby, ...unrelated });
  const { work, store } = workspace(context);
  const github = createGithubClient({ fetch: mockGithubFetch(remote.routes).fetch });
  const importer = createImporter({ store, github, gitRoot: work, remoteUrl: () => remote.dir });
  store.enqueueImport({ owner: 'acme', name: 'widgets', defaultBranch: 'main' }, Date.now());
  await importer.drain();

  const limit = 10 * 30_100;
  for (const name of ['REPO_MASTER_FETCH_BYTES', 'REPO_MASTER_SOURCE_FETCH_BYTES']) {
    const previous = process.env[name];
    process.env[name] = String(limit);
    context.after(() => {
      if (previous === undefined) delete process.env[name];
      else process.env[name] = previous;
    });
  }

  const app = createApp({ store, gitRoot: work, graph: store.graph });
  context.after(() => app.close());
  const impact = (await app.inject('/api/repositories/acme/widgets/merges/1/impact')).json();
  strictEqual(impact.state, 'available');
  const helper = impact.findings.find((finding: { changed: { id: string } }) => finding.changed.id === 'symbol:lib/util.ts#helper');
  ok(helper, 'the changed helper is still analysed');

  const path = localRepositoryPath(work, { owner: 'acme', name: 'widgets' });
  const stored = storedBytes(path, remote.before, remote.landed);
  ok(stored <= 2 * limit, `${stored} bytes stored for limits of ${limit} each`);
  for (let index = 0; index < 8; index += 1) {
    throws(() => gitIn(path, 'cat-file', '-e', `${remote.landed}:media/asset-${index}.txt`));
  }
  strictEqual(gitIn(path, 'show', `${remote.landed}:lib/util.ts`).includes('return 2;'), true);

  const notSearched = impact.coverage.limits.find((item: { detail: string }) => item.detail.includes('not downloaded yet'));
  ok(notSearched, 'the coverage says how many source files could not be searched');
  ok(notSearched.count > 0 && notSearched.count < 24, String(notSearched.count));
  const skipped = Array.from({ length: 24 }, (_, index) => `lib/module-${String(index).padStart(2, '0')}.ts`).find((item) => {
    try {
      gitIn(path, 'cat-file', '-e', `${remote.landed}:${item}`);
      return false;
    } catch {
      return true;
    }
  })!;
  ok(skipped, 'a source file past the limit is not stored');

  const source = await app.inject(`/api/repositories/acme/widgets/source?revision=${remote.landed}&path=lib/util.ts&start=1&end=2`);
  strictEqual(source.statusCode, 200);
  const unread = await app.inject(`/api/repositories/acme/widgets/source?revision=${remote.landed}&path=${skipped}&start=1&end=1`);
  strictEqual(unread.statusCode, 404);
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
    github: createGithubClient({ fetch: fetchWithLimit, token: 'secret-token', budget: createRateBudget({ now: () => clock.value }) }),
    gitRoot: work,
    remoteUrl: () => landing.path,
    now: () => clock.value,
    mergeConcurrency: 1,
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
  strictEqual(waiting.status, 'browsable');
  strictEqual(await importer.runOnce(), false);

  clock.value = resetSeconds * 1000;
  await importer.drain();
  const finished = store.repositories()[0];
  deepStrictEqual(
    finished.merges.map((merge) => merge.status),
    ['ready', 'partial', 'ready', 'partial', 'partial', 'ready'],
  );
  // A rate-limit recovery must produce the same exact comparisons and may not
  // turn repeated subject strings or an unavailable branch point into full PR proof.
  for (const merge of finished.merges) if (merge.status === 'partial') {
    const pull = Object.values(landing.pulls).find(item => item.number === merge.number)!;
    strictEqual(merge.basis, 'submitted-patch');
    strictEqual(merge.before, landing.git('merge-base', '--all', pull.baseSha, pull.headSha));
    strictEqual(merge.landed, pull.headSha);
  }
  strictEqual(finished.merges.some((merge) => merge.reason), false);
});

test('an import pauses before the budget runs out and resumes after the reset', async (context) => {
  const landing = createLandingRemote();
  const { work, store } = workspace(context);
  context.after(() => landing.cleanup());
  const mock = mockGithubFetch({
    '/repos/acme/widgets': identity,
    [listing]: Object.values(landing.pulls).map((pull) => ({ number: pull.number, merged_at: `2026-02-0${pull.number}T00:00:00Z` })),
    ...landing.routes('acme', 'widgets'),
  });
  const clock = { value: Date.now() };
  const resetSeconds = Math.floor(clock.value / 1000) + 3600;
  let left = 4;
  const withBudget = (async (input: string | URL | Request, init?: RequestInit) => {
    const response = await mock.fetch(input, init);
    const reset = clock.value >= resetSeconds * 1000;
    left -= 1;
    response.headers.set('x-ratelimit-remaining', reset ? '5000' : String(left));
    response.headers.set('x-ratelimit-reset', String(reset ? resetSeconds + 3600 : resetSeconds));
    return response;
  }) as typeof fetch;
  const github = createGithubClient({ fetch: withBudget, budget: createRateBudget({ now: () => clock.value }) });
  const importer = createImporter({ store, github, gitRoot: work, remoteUrl: () => landing.path, now: () => clock.value, mergeConcurrency: 1 });
  store.enqueueImport({ owner: 'acme', name: 'widgets', defaultBranch: 'main' }, clock.value);

  await importer.runOnce();
  const requests = mock.calls.length;
  strictEqual(requests, 2, 'the import stops at the reserve instead of failing mid-way');
  const waiting = store.repositories()[0];
  strictEqual(waiting.status, 'browsable');
  ok(waiting.failureReason?.includes(new Date(resetSeconds * 1000).toISOString()), waiting.failureReason);
  ok(waiting.merges.some((merge) => merge.status === 'queued' && /rate limit/.test(merge.reason ?? '')));
  strictEqual(waiting.merges.some((merge) => merge.status === 'failed'), false);
  strictEqual(await importer.runOnce(), false);
  strictEqual(mock.calls.length, requests);

  clock.value = resetSeconds * 1000;
  await importer.drain();
  strictEqual(store.repositories()[0].status, 'partial');
  strictEqual(store.repositories()[0].merges.every((merge) => merge.status === 'ready' || merge.status === 'partial'), true);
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
