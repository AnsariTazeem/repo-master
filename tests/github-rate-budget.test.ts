import { deepStrictEqual, rejects, strictEqual } from 'node:assert/strict';
import { test } from 'node:test';
import { createGithubClient, GithubError } from '../src/server/repositories/github.ts';
import { createRateBudget } from '../src/server/repositories/rate-budget.ts';
import { mockGithubFetch } from './support/mock-github.ts';

const repo = { name: 'widgets', private: false, default_branch: 'main', owner: { login: 'acme' } };
const limitHeaders = (remaining: number, reset: number) => ({ 'x-ratelimit-remaining': String(remaining), 'x-ratelimit-reset': String(reset) });

test('records remaining calls and the reset time from every response', async () => {
  const budget = createRateBudget({ now: () => 1_000_000 });
  const { fetch } = mockGithubFetch({ '/repos/acme/widgets': { headers: limitHeaders(41, 1_003_600), body: repo } });
  const github = createGithubClient({ fetch, budget, token: undefined });
  strictEqual(github.status!().remaining, null);
  await github.repository('acme', 'widgets');
  deepStrictEqual(github.status!(), { authenticated: false, remaining: 41, resetAt: 1_003_600 });
});

test('stops calling GitHub before the budget is exhausted and resumes after the reset', async () => {
  let clock = 1_000_000;
  const budget = createRateBudget({ now: () => clock, reserve: 2 });
  const { fetch, calls } = mockGithubFetch({ '/repos/acme/widgets': { headers: limitHeaders(2, 1_000 + 3600), body: repo } });
  const github = createGithubClient({ fetch, budget });
  await github.repository('acme', 'widgets');
  strictEqual(calls.length, 1);
  await rejects(github.repository('acme', 'widgets'), (error) => {
    strictEqual(error instanceof GithubError && error.status, 429);
    strictEqual((error as GithubError).resetAt, 4600);
    strictEqual((error as GithubError).retryable, true);
    return true;
  });
  strictEqual(calls.length, 1, 'no request is sent while paused');
  clock = 4_600_000;
  await github.repository('acme', 'widgets');
  strictEqual(calls.length, 2);
});

test('concurrent requests share the budget', async () => {
  const budget = createRateBudget({ now: () => 0, reserve: 0 });
  budget.record(new Headers(limitHeaders(3, 100)));
  strictEqual(budget.acquire(), undefined);
  strictEqual(budget.acquire(), undefined);
  strictEqual(budget.acquire(), undefined);
  strictEqual(budget.acquire(), 100);
  budget.release();
  strictEqual(budget.acquire(), undefined, 'a finished call frees its slot until its headers arrive');
  strictEqual(budget.acquire(), 100);
});

test('keeps the lowest remaining count within one window', () => {
  const budget = createRateBudget({ now: () => 0 });
  budget.record(new Headers(limitHeaders(10, 100)));
  budget.record(new Headers(limitHeaders(12, 100)));
  deepStrictEqual(budget.status(), { remaining: 10, resetAt: 100 });
  budget.record(new Headers(limitHeaders(59, 200)));
  deepStrictEqual(budget.status(), { remaining: 59, resetAt: 200 });
});

test('reports whether a token is configured without exposing it', () => {
  const secret = 'ghp_secret_value_123';
  const { fetch } = mockGithubFetch({});
  const github = createGithubClient({ fetch, token: secret });
  strictEqual(github.status!().authenticated, true);
  strictEqual(JSON.stringify(github.status!()).includes(secret), false);
});

test('reads reset times written as current ten digit epoch seconds', () => {
  const budget = createRateBudget({ now: () => 1_700_000_000_000 });
  budget.record(new Headers(limitHeaders(7, 1_700_003_600)));
  deepStrictEqual(budget.status(), { remaining: 7, resetAt: 1_700_003_600 });
});

test('passes the caller signal to fetch so a request can be cancelled', async () => {
  const signals: (AbortSignal | undefined)[] = [];
  const github = createGithubClient({
    token: undefined,
    fetch: ((_url: unknown, init?: RequestInit) =>
      new Promise((_, reject) => {
        signals.push(init?.signal ?? undefined);
        init?.signal?.addEventListener('abort', () => reject(init.signal!.reason));
      })) as typeof fetch,
  });
  const controller = new AbortController();
  const request = github.commit('acme', 'widgets', 'a'.repeat(40), controller.signal);
  strictEqual(signals.length, 1);
  strictEqual(signals[0]?.aborted, false);
  controller.abort();
  strictEqual(signals[0]?.aborted, true);
  await rejects(request, (error) => error instanceof GithubError);
});
