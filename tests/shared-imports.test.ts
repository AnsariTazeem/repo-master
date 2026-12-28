import { deepStrictEqual, ok, strictEqual } from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { createApp } from '../src/server/app.ts';
import { directoryBytes, inspectLandedChanges } from '../src/server/git/index.ts';
import { createImportService } from '../src/server/jobs/import-service.ts';
import { createImporter } from '../src/server/jobs/importer.ts';
import { localRepositoryPath } from '../src/server/merges/index.ts';
import { forgetWorkspaces } from '../src/server/packages/index.ts';
import { createGithubClient } from '../src/server/repositories/github.ts';
import { fairOrder, openStore } from '../src/server/store/store.ts';
import { createLandingRemote } from './support/landing-fixture.ts';
import { mockGithubFetch } from './support/mock-github.ts';
import { createSyntheticMonorepo } from './support/synthetic-monorepo.ts';

const visitors = ['ann', 'ben', 'cat', 'dan', 'eve'];
/** Every visitor imports the monorepo; Ann also asks for three more repositories, the others for one each. */
const extra: Record<string, string[]> = { ann: ['a1', 'a2', 'a3'], ben: ['b1'], cat: ['c1'], dan: ['d1'], eve: ['e1'] };
const smallNames = Object.values(extra).flat();

let mono: Awaited<ReturnType<typeof createSyntheticMonorepo>>;
let small: ReturnType<typeof createLandingRemote>;
let gitRoot: string;

before(async () => {
  mono = await createSyntheticMonorepo();
  small = createLandingRemote();
  gitRoot = mkdtempSync(join(tmpdir(), 'repo-master-shared-'));
});
after(() => {
  forgetWorkspaces();
  mono.remove();
  small.cleanup();
  rmSync(gitRoot, { recursive: true, force: true });
});

const smallMerges = [
  { number: 1, merged_at: '2026-02-01T00:00:00Z' },
  { number: 2, merged_at: '2026-02-02T00:00:00Z' },
];

function smallRoutes(name: string) {
  const routes = small.routes('acme', name);
  // Register both page sizes: the importer fetches a small first page then the full listing.
  routes[`/repos/acme/${name}/pulls?state=closed&base=main&sort=updated&direction=desc&per_page=10&page=1`] = smallMerges;
  routes[`/repos/acme/${name}/pulls?state=closed&base=main&sort=updated&direction=desc&per_page=100&page=1`] = smallMerges;
  return routes;
}

function setup(limits: { maxGitBytes?: number } = {}) {
  const routes: Record<string, unknown> = { '/repos/acme/mono': { name: 'mono', private: false, default_branch: 'main', owner: { login: 'acme' } }, ...mono.routes('acme', 'mono') };
  for (const name of smallNames) Object.assign(routes, { [`/repos/acme/${name}`]: { name, private: false, default_branch: 'main', owner: { login: 'acme' } } }, smallRoutes(name));
  const { fetch, calls } = mockGithubFetch(routes);
  const store = openStore(':memory:', []);
  const github = createGithubClient({ fetch });
  const claimed: string[] = [];
  const claimJob = store.claimJob.bind(store);
  store.claimJob = (now, leaseMs, options) => {
    const job = claimJob(now, leaseMs, options);
    if (job) claimed.push(job.name);
    return job;
  };
  const importer = createImporter({
    store,
    github,
    gitRoot,
    remoteUrl: (_owner, name) => (name === 'mono' ? mono.dir : small.path),
    retryDelayMs: 0,
    concurrency: 2,
    perVisitor: 1,
  });
  const app = createApp({ store, gitRoot, visitors: store, github, imports: createImportService({ store, github, importer, gitRoot, limits }) });
  const browser = () => {
    let cookie = '';
    return async (method: 'GET' | 'POST', url: string, payload?: object) => {
      const response = await app.inject({ method, url, payload, headers: cookie ? { cookie } : {} });
      const set = response.headers['set-cookie'];
      if (typeof set === 'string') cookie = set.split(';')[0];
      return response;
    };
  };
  return { app, store, importer, calls, claimed, browser, close: async () => (await importer.idle(), await app.close(), store.close()) };
}

test('round-robin order serves every visitor before a visitor gets a second job', () => {
  const rows = [1, 2, 3, 4].map((id) => ({ id, visitor: 'ann', runAfter: 0 })).concat([5, 6].map((id) => ({ id, visitor: id === 5 ? 'ben' : 'cat', runAfter: 0 })));
  deepStrictEqual(fairOrder(rows, new Map(), new Map()), [1, 5, 6, 2, 3, 4]);
  // A visitor served most recently waits behind the others; one at its running limit is passed over.
  deepStrictEqual(fairOrder(rows, new Map([['ann', 10]]), new Map()), [5, 6, 1, 2, 3, 4]);
  deepStrictEqual(fairOrder(rows, new Map(), new Map([['ann', 1]]), 1), [5, 6]);
});

test('five visitors importing at once share one fetch per repository, a fair order and private collections', async (context) => {
  const app = setup();
  context.after(app.close);
  const tabs = Object.fromEntries(visitors.map((visitor) => [visitor, app.browser()]));

  // Ann queues all of her repositories first; the others follow.
  const positions: Record<string, number | undefined> = {};
  for (const visitor of visitors) {
    for (const name of [...extra[visitor], 'mono'].sort()) {
      const response = await tabs[visitor]('POST', '/api/repositories', { url: `https://github.com/acme/${name}` });
      strictEqual(response.statusCode, 202, response.body);
      if (visitor === 'eve' && name === 'e1') positions.e1 = response.json().repository.queuePosition;
    }
  }
  ok(positions.e1 !== undefined && positions.e1 > 0, 'a waiting import reports its place in the queue');
  const listed = (await tabs.eve('GET', '/api/repositories')).json().repositories;
  ok(listed.some((repository: { queuePosition?: number }) => typeof repository.queuePosition === 'number'));

  app.importer.kick();
  // The API answers quickly while the imports run.
  const slowest = { list: 0, health: 0 };
  let rounds = 0;
  const watching = (async () => {
    while (rounds < 400) {
      rounds += 1;
      for (const [key, url] of [['list', '/api/repositories'], ['health', '/api/health']] as const) {
        const started = performance.now();
        const response = await tabs[visitors[rounds % 5]]('GET', url);
        strictEqual(response.statusCode, 200);
        slowest[key] = Math.max(slowest[key], performance.now() - started);
      }
      const pending = app.store.repositories().some((repository) => repository.status === 'queued' || repository.status === 'importing');
      if (!pending) return;
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
  })();
  await watching;
  await app.importer.idle();
  ok(rounds > 1, 'the API was checked while jobs ran');
  ok(slowest.list < 300 && slowest.health < 300, `slowest list ${slowest.list.toFixed(0)} ms, health ${slowest.health.toFixed(0)} ms`);

  // One import per repository, however many visitors asked for it.
  const listings = (name: string) => app.calls.filter((call) => call.url.startsWith(`/repos/acme/${name}/pulls?`)).length;
  strictEqual(listings('mono'), 1);
  for (const name of smallNames) strictEqual(listings(name), 1, name);
  deepStrictEqual([...app.claimed].sort(), ['mono', ...smallNames].sort());
  ok(existsSync(localRepositoryPath(gitRoot, { owner: 'acme', name: 'mono' })));

  // Ann asked first, so her first repository leads; then every other visitor is served before her second one.
  const firstOf = (names: string[]) => Math.min(...names.map((name) => app.claimed.indexOf(name)));
  const annSecond = [...extra.ann, 'mono'].map((name) => app.claimed.indexOf(name)).sort((a, b) => a - b)[1];
  for (const visitor of ['ben', 'cat', 'dan', 'eve']) ok(firstOf(extra[visitor]) < annSecond, `${visitor} was served before Ann's second job: ${app.claimed}`);

  // The merge of the monorepo is imported for everybody.
  const merges = (await tabs.cat('GET', '/api/repositories/acme/mono/merges')).json();
  deepStrictEqual(merges.merges.map((merge: { number: number; status: string }) => [merge.number, merge.status]), [[1, 'ready']]);

  // Nobody sees another visitor's collection.
  for (const visitor of visitors) {
    const names = (await tabs[visitor]('GET', '/api/repositories')).json().repositories.map((repository: { name: string }) => repository.name).sort();
    deepStrictEqual(names, [...extra[visitor], 'mono'].sort(), visitor);
    for (const other of visitors.filter((name) => name !== visitor)) {
      strictEqual((await tabs[visitor]('GET', `/api/repositories/acme/${extra[other][0]}/merges`)).statusCode, 404);
    }
  }
});

test('the Git data budget evicts the repository nobody opened for longest and fetches it again on the next open', async (context) => {
  const root = mkdtempSync(join(tmpdir(), 'repo-master-evict-'));
  const routes: Record<string, unknown> = {};
  for (const name of ['b1', 'c1', 'd1', 'e1']) Object.assign(routes, { [`/repos/acme/${name}`]: { name, private: false, default_branch: 'main', owner: { login: 'acme' } } }, smallRoutes(name));
  const { fetch, calls } = mockGithubFetch(routes);
  const store = openStore(':memory:', []);
  const github = createGithubClient({ fetch });
  const importer = createImporter({ store, github, gitRoot: root, remoteUrl: () => small.path, retryDelayMs: 0 });
  context.after(async () => {
    await importer.idle();
    store.close();
    rmSync(root, { recursive: true, force: true });
  });
  const open = createImportService({ store, github, importer, gitRoot: root });
  for (const name of ['b1', 'c1', 'd1']) await open.submit({ url: `https://github.com/acme/${name}` }, 'ann');
  await importer.idle();
  // Indexing is not part of this check; finish the queued indexing jobs so the repositories are idle.
  for (let job = store.claimIndexJob(Date.now(), 1000); job; job = store.claimIndexJob(Date.now(), 1000)) store.publishIndex(job, [], 'indexed');
  store.touchRepository('acme', 'b1', 1);
  store.touchRepository('acme', 'c1', Date.now());
  store.touchRepository('acme', 'd1', Date.now());
  const used = await directoryBytes(root);
  const oldest = await directoryBytes(localRepositoryPath(root, { owner: 'acme', name: 'b1' }));
  ok(oldest > 0 && used > oldest);

  // With a budget just under what is held, a new repository makes room by evicting the least recently opened one.
  const bounded = createImportService({ store, github, importer, gitRoot: root, limits: { maxGitBytes: used - 1 } });
  await bounded.submit({ url: 'https://github.com/acme/e1' }, 'ben');
  deepStrictEqual(store.repositories().map((repository) => repository.name).sort(), ['c1', 'd1', 'e1']);
  strictEqual(existsSync(localRepositoryPath(root, { owner: 'acme', name: 'b1' })), false);
  deepStrictEqual([...store.members('ann')].sort(), ['acme/c1', 'acme/d1']);
  await importer.idle();

  // Opening it again fetches it again.
  const listed = () => calls.filter((call) => call.url.startsWith('/repos/acme/b1/pulls?')).length;
  strictEqual(listed(), 1);
  await open.submit({ url: 'https://github.com/acme/b1' }, 'ann');
  await importer.idle();
  strictEqual(listed(), 2);
  ok(existsSync(localRepositoryPath(root, { owner: 'acme', name: 'b1' })));
  strictEqual(store.repositories().find((repository) => repository.name === 'b1')?.merges.length, 2);
});

test('an import without public confirmation returns a retry time without occupying the queue', async (context) => {
  const now = Date.now();
  const resetAt = Math.floor(now / 1000) + 600;
  const { fetch } = mockGithubFetch({
    '/repos/acme/widgets': { status: 403, headers: { 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': String(resetAt) }, body: { message: 'API rate limit exceeded' } },
  });
  const store = openStore(':memory:', []);
  const github = createGithubClient({ fetch });
  let kicks = 0;
  const importer = { kick() { kicks++; } };
  const app = createApp({ store, github, visitors: store, imports: createImportService({ store, github, importer, now: () => now }) });
  context.after(async () => (await app.close(), store.close()));
  const response = await app.inject({ method: 'POST', url: '/api/repositories', payload: { url: 'https://github.com/acme/widgets' } });
  strictEqual(response.statusCode, 429, response.body);
  strictEqual(response.headers['retry-after'], '600');
  strictEqual(response.headers['cache-control'], 'private, no-store');
  deepStrictEqual(Object.keys(response.json()), ['error']);
  deepStrictEqual(store.repositories(), []);
  strictEqual(store.visitorCount(), 0);
  strictEqual(store.claimJob(resetAt * 1000 + 1, 1000), undefined);
  strictEqual(kicks, 0);
});

test('an import that reaches its time limit ends as partial with the reason and resumes on the next open', async (context) => {
  const root = mkdtempSync(join(tmpdir(), 'repo-master-budget-'));
  const { fetch } = mockGithubFetch({ '/repos/acme/b1': { name: 'b1', private: false, default_branch: 'main', owner: { login: 'acme' } }, ...smallRoutes('b1') });
  const store = openStore(':memory:', []);
  const github = createGithubClient({ fetch });
  let budget = { repositoryMs: 1 };
  const make = () => createImporter({ store, github, gitRoot: root, remoteUrl: () => small.path, retryDelayMs: 0, budget });
  let importer = make();
  context.after(async () => {
    await importer.idle();
    store.close();
    rmSync(root, { recursive: true, force: true });
  });
  await createImportService({ store, github, importer, gitRoot: root }).submit({ url: 'https://github.com/acme/b1' }, 'ann');
  await importer.idle();
  const stopped = store.repositories()[0];
  strictEqual(stopped.status, 'partial');
  ok(stopped.failureReason?.includes('time limit'), stopped.failureReason);
  // #2 is newest and must settle first. Its multiple submitted commits and
  // differently identified native single-parent landing prove only the submitted
  // comparison, not the full landed range. The one-millisecond repository limit
  // must still leave #1 queued with no published comparison pins.
  deepStrictEqual(stopped.merges.map(({ number, status }) => [number, status]), [[1, 'queued'], [2, 'partial']]);
  const waiting = stopped.merges.find(m => m.number === 1)!;
  strictEqual(waiting.before, '');
  strictEqual(waiting.landed, '');
  const submitted = small.pulls.squash;
  const branchPoint = small.git('merge-base', '--all', submitted.baseSha, submitted.headSha);
  const submittedPins = stopped.merges.find(m => m.number === 2)!;
  strictEqual(submittedPins.basis, 'submitted-patch');
  strictEqual(submittedPins.before, branchPoint);
  strictEqual(submittedPins.landed, submitted.headSha);
  strictEqual(submittedPins.label, 'Submitted patch: the landed range could not be proven');
  deepStrictEqual((await inspectLandedChanges(localRepositoryPath(root, stopped), submittedPins.before, submittedPins.landed)).files.map(f => f.path), ['squash.txt']);

  budget = { repositoryMs: 0 };
  importer = make();
  await createImportService({ store, github, importer, gitRoot: root }).submit({ url: 'https://github.com/acme/b1' }, 'ann');
  await importer.idle();
  const resumed = store.repositories()[0];
  deepStrictEqual(resumed.merges.map(({ number, status }) => [number, status]), [[1, 'ready'], [2, 'partial']]);
  const preserved = resumed.merges.find(m => m.number === 2)!;
  deepStrictEqual([preserved.before, preserved.landed, preserved.basis, preserved.label],
    [branchPoint, submitted.headSha, 'submitted-patch', submittedPins.label]);
  const landed = small.pulls.mergeCommit.mergeCommit!;
  const realFirst = small.git('cat-file', 'commit', landed).split('\n').find(line => line.startsWith('parent '))!.slice(7);
  const exact = resumed.merges.find(m => m.number === 1)!;
  strictEqual(exact.before, realFirst);
  strictEqual(exact.landed, landed);
  strictEqual(exact.basis, 'merge-commit');
  deepStrictEqual((await inspectLandedChanges(localRepositoryPath(root, resumed), exact.before, exact.landed)).files.map(f => f.path), ['merged.txt']);
  strictEqual(resumed.status, 'partial');
  ok(resumed.failureReason?.includes('uses the submitted patch'), resumed.failureReason);
  ok(!resumed.failureReason?.includes('time limit'), resumed.failureReason);
});

/** Git processes started for a directory that are still running. */
const runningGit = (directory: string) => {
  const result = spawnSync('pgrep', ['-f', '--', `^git .*${directory}`], { encoding: 'utf8' });
  return result.stdout.trim().split('\n').filter(Boolean);
};

test('a merge that takes longer than its limit is reported with the reason instead of hanging', async () => {
  for (let round = 0; round < 20; round += 1) {
    const root = mkdtempSync(join(tmpdir(), 'repo-master-merge-budget-'));
    const { fetch } = mockGithubFetch({ '/repos/acme/c1': { name: 'c1', private: false, default_branch: 'main', owner: { login: 'acme' } }, ...smallRoutes('c1') });
    const store = openStore(':memory:', []);
    const github = createGithubClient({ fetch });
    const importer = createImporter({ store, github, gitRoot: root, remoteUrl: () => small.path, retryDelayMs: 0, budget: { mergeMs: 1 } });
    try {
      await createImportService({ store, github, importer, gitRoot: root }).submit({ url: 'https://github.com/acme/c1' }, 'ann');
      await importer.idle();
      const [repository] = store.repositories();
      ok(repository.merges.every((merge) => merge.status === 'failed' && merge.reason?.includes('longer than its limit')), JSON.stringify(repository.merges));
      ok(repository.failureReason?.includes('could not be imported'), repository.failureReason);
      deepStrictEqual(runningGit(root), []);
    } finally {
      await importer.idle();
      store.close();
      rmSync(root, { recursive: true, force: true });
    }
  }
});

test('a queued merge receives its own full time budget after acquiring a slot', async (context) => {
  const root = mkdtempSync(join(tmpdir(), 'repo-master-slot-budget-'));
  const { fetch } = mockGithubFetch({ '/repos/acme/c1': { name: 'c1', private: false, default_branch: 'main', owner: { login: 'acme' } }, ...smallRoutes('c1') });
  const store = openStore(':memory:', []);
  const real = createGithubClient({ fetch });
  let first = true;
  const github: typeof real = {
    ...real,
    commit: (...args) => {
      if (!first) return real.commit(...args);
      first = false;
      // The first PR occupies the only slot until its own deadline; the other has not started yet.
      return new Promise<never>((_, reject) => args[3]!.addEventListener('abort', () => reject(args[3]!.reason), { once: true }));
    },
  };
  const importer = createImporter({ store, github, gitRoot: root, remoteUrl: () => small.path,
    mergeConcurrency: 1, budget: { mergeMs: 2_000 } });
  context.after(async () => {
    await importer.idle();
    store.close();
    rmSync(root, { recursive: true, force: true });
  });
  await createImportService({ store, github, importer, gitRoot: root }).submit({ url: 'https://github.com/acme/c1' }, 'ann');
  await importer.idle();
  const [repository] = store.repositories();
  deepStrictEqual(repository.merges.map((merge) => merge.status).sort(), ['failed', 'ready']);
});

test('an import does not go idle until the work aborted at a merge limit has ended', async () => {
  const root = mkdtempSync(join(tmpdir(), 'repo-master-merge-abort-'));
  const { fetch } = mockGithubFetch({ '/repos/acme/c1': { name: 'c1', private: false, default_branch: 'main', owner: { login: 'acme' } }, ...smallRoutes('c1') });
  const store = openStore(':memory:', []);
  const real = createGithubClient({ fetch });
  let aborted = 0;
  let ended = 0;
  const github = {
    ...real,
    commit: (_owner: string, _name: string, _revision: string, signal?: AbortSignal) =>
      new Promise<never>((_, reject) => {
        signal?.addEventListener('abort', () => {
          aborted += 1;
          setTimeout(() => {
            ended += 1;
            reject(signal.reason);
          }, 150);
        });
      }),
  };
  const importer = createImporter({ store, github, gitRoot: root, remoteUrl: () => small.path, retryDelayMs: 0, budget: { mergeMs: 20 } });
  try {
    await createImportService({ store, github, importer, gitRoot: root }).submit({ url: 'https://github.com/acme/c1' }, 'ann');
    await importer.idle();
    ok(aborted > 0, 'the time limit aborted the work');
    strictEqual(ended, aborted, 'every aborted call had ended when the importer went idle');
  } finally {
    store.close();
    rmSync(root, { recursive: true, force: true });
  }
});
