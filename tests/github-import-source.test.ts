import { deepStrictEqual, rejects, strictEqual, throws } from 'node:assert/strict';
import { test } from 'node:test';
import { createGithubClient, GithubError } from '../src/server/repositories/github.ts';
import { parseBranch, parseRepositoryUrl, RequestError } from '../src/server/repositories/repository-url.ts';
import { mockGithubFetch } from './support/mock-github.ts';

const a = 'a'.repeat(40);
const b = 'b'.repeat(40);

test('accepts only plain https GitHub repository URLs', () => {
  deepStrictEqual(parseRepositoryUrl('https://github.com/RocketChat/Rocket.Chat'), { owner: 'RocketChat', name: 'Rocket.Chat' });
  deepStrictEqual(parseRepositoryUrl(' https://github.com/acme/widgets '), { owner: 'acme', name: 'widgets' });
  for (const bad of [
    'http://github.com/acme/widgets',
    'https://github.com/acme',
    'https://github.com/acme/widgets/',
    'https://github.com/acme/widgets/pull/1',
    'https://github.com/acme/widgets.git',
    'https://github.com/acme/widgets?x=1',
    'https://github.com/acme/widgets#readme',
    'https://user@github.com/acme/widgets',
    'https://github.com:443/acme/widgets',
    'https://www.github.com/acme/widgets',
    'https://github.com.evil.example/acme/widgets',
    'https://github.com/-acme/widgets',
    'https://github.com/acme/..',
    'https://github.com/acme/wid gets',
    'git@github.com:acme/widgets.git',
    '',
    42,
    undefined,
  ]) {
    throws(() => parseRepositoryUrl(bad), RequestError, String(bad));
  }
});

test('validates branch names', () => {
  strictEqual(parseBranch(undefined), undefined);
  strictEqual(parseBranch(''), undefined);
  strictEqual(parseBranch('release/1.x'), 'release/1.x');
  for (const bad of ['-x', '../x', 'a..b', '/a', 'a/', 'a b', 'a;b', 'x.lock', 7]) throws(() => parseBranch(bad), RequestError, String(bad));
});

test('reads identity, default branch and recent merged pulls from the GitHub API', async () => {
  const { fetch, calls } = mockGithubFetch({
    '/repos/acme/widgets': { name: 'widgets', private: false, default_branch: 'trunk', owner: { login: 'Acme' } },
    '/repos/acme/widgets/pulls?state=closed&base=trunk&sort=updated&direction=desc&per_page=10&page=1': [
      { number: 1, merged_at: '2026-01-01T00:00:00Z' },
      { number: 2, merged_at: null },
      { number: 3, merged_at: '2026-01-03T00:00:00Z' },
      { number: 4, merged_at: '2026-01-02T00:00:00Z' },
    ],
    '/repos/acme/widgets/pulls/3': {
      html_url: 'https://github.com/acme/widgets/pull/3',
      merged_at: '2026-01-03T00:00:00Z',
      commits: 2,
      merge_commit_sha: a,
      base: { sha: b },
      head: { sha: a },
    },
    [`/repos/acme/widgets/commits/${a}`]: { sha: a, parents: [{ sha: b }], commit: { message: 'Subject line\n\nbody' } },
  });
  const github = createGithubClient({ fetch, token: 'secret-token' });

  deepStrictEqual(await github.repository('acme', 'widgets'), { owner: 'Acme', name: 'widgets', defaultBranch: 'trunk' });
  deepStrictEqual((await github.mergedPulls('acme', 'widgets', 'trunk', 2)).map((pull) => pull.number), [3, 4]);
  deepStrictEqual(await github.pull('acme', 'widgets', 3), {
    number: 3,
    url: 'https://github.com/acme/widgets/pull/3',
    mergedAt: '2026-01-03T00:00:00Z',
    commits: 2,
    mergeCommit: a,
    baseSha: b,
    headSha: a,
  });
  deepStrictEqual(await github.commit('acme', 'widgets', a), { sha: a, parents: [b], subject: 'Subject line' });
  strictEqual(calls[0].headers.authorization, 'Bearer secret-token');
});

test('repository metadata must affirm public visibility', async () => {
  const identity = { name: 'widgets', default_branch: 'main', owner: { login: 'acme' } };
  const lookup = (body: unknown) =>
    createGithubClient({ fetch: mockGithubFetch({ '/repos/acme/widgets': { body } }).fetch }).repository('acme', 'widgets');
  for (const flags of [{ private: false }, { private: false, visibility: 'public' }]) {
    deepStrictEqual(await lookup({ ...identity, ...flags }), { owner: 'acme', name: 'widgets', defaultBranch: 'main' });
  }
  // Explicitly non-public repositories are indistinguishable from a missing one.
  for (const flags of [
    { private: true }, { private: true, visibility: 'public' },
    { private: false, visibility: 'private' }, { private: false, visibility: 'internal' },
  ]) {
    await rejects(lookup({ ...identity, ...flags }), (e: unknown) => e instanceof GithubError && e.status === 404 && !e.retryable);
  }
  // Missing or unfamiliar evidence must not be treated as either public or definitively deleted.
  for (const body of [
    [], {}, { ...identity }, { ...identity, visibility: 'public' }, { ...identity, private: null },
    { ...identity, private: 'false' }, { ...identity, private: false, visibility: null },
    { ...identity, private: false, visibility: 'unknown' }, { ...identity, private: false, owner: null },
  ]) {
    await rejects(lookup(body), (e: unknown) => e instanceof GithubError && e.status === 502 && e.retryable);
  }
  const unreadable = createGithubClient({ fetch: async () => new Response('not JSON', { status: 200 }) });
  await rejects(unreadable.repository('acme', 'widgets'), (e: unknown) => e instanceof GithubError && e.status === 502 && e.retryable);
});

test('sends no authorization header without a token and keeps tokens out of errors', async () => {
  const { fetch, calls } = mockGithubFetch({ '/repos/acme/widgets': { name: 'widgets', private: false, default_branch: 'main', owner: { login: 'acme' } } });
  await createGithubClient({ fetch, token: undefined }).repository('acme', 'widgets');
  strictEqual('authorization' in calls[0].headers, false);

  const failing = createGithubClient({ fetch: mockGithubFetch({ '/repos/acme/widgets': { status: 500, body: { message: 'secret-token' } } }).fetch, token: 'secret-token' });
  await rejects(() => failing.repository('acme', 'widgets'), (error: Error) => !error.message.includes('secret-token'));
});

test('classifies GitHub failures as retryable or permanent', async () => {
  const github = createGithubClient({
    fetch: mockGithubFetch({
      '/repos/a/missing': { status: 404 },
      '/repos/a/private': { body: { name: 'private', private: true, default_branch: 'main', owner: { login: 'a' } } },
      '/repos/a/limited': { status: 403, headers: { 'x-ratelimit-remaining': '0' } },
      '/repos/a/broken': { status: 502 },
      '/repos/a/forbidden': { status: 403 },
    }).fetch,
  });
  const failure = async (name: string) => {
    try {
      await github.repository('a', name);
    } catch (error) {
      if (error instanceof GithubError) return [error.status, error.retryable];
    }
  };
  deepStrictEqual(await failure('missing'), [404, false]);
  deepStrictEqual(await failure('private'), [404, false]);
  deepStrictEqual(await failure('limited'), [429, true]);
  deepStrictEqual(await failure('broken'), [502, true]);
  deepStrictEqual(await failure('forbidden'), [403, false]);

  const offline = createGithubClient({ fetch: (async () => { throw new TypeError('offline'); }) as typeof fetch });
  await rejects(() => offline.repository('a', 'b'), (error: GithubError) => error.retryable);
});
