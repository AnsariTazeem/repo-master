import { deepStrictEqual, strictEqual } from 'node:assert/strict';
import { test } from 'node:test';
import { createApp } from '../src/server/app.ts';
import { readProcessDiagnostics } from '../src/server/http/process-diagnostics.ts';
import { createGithubClient, tokenNotice } from '../src/server/repositories/github.ts';
import { mockGithubFetch } from './support/mock-github.ts';
import { startServer } from './support/start-server.ts';

const secret = 'ghp_health_secret_456';

test('in-process diagnostics retain token/rate state; public health cannot reveal it', async (context) => {
  const { fetch } = mockGithubFetch({
    '/repos/acme/widgets': {
      headers: { 'x-ratelimit-remaining': '4990', 'x-ratelimit-reset': '4000000000' },
      body: { name: 'widgets', private: false, default_branch: 'main', owner: { login: 'acme' } },
    },
  });
  const github = createGithubClient({ fetch, token: secret });
  const app = createApp({ github });
  context.after(() => app.close());

  deepStrictEqual(readProcessDiagnostics(app).github, { authenticated: true, remaining: null, resetAt: null });
  await github.repository('acme', 'widgets');
  const response = await app.inject('/api/health');
  deepStrictEqual(response.json(),{status:'ok'});
  const { routes, cache, ...health } = readProcessDiagnostics(app);
  deepStrictEqual(Object.keys(routes), ['/api/health']);
  deepStrictEqual(cache.mergeViews.hits, 0);
  deepStrictEqual(health, {
    status: 'ok',
    github: { authenticated: true, remaining: 4990, resetAt: new Date(4_000_000_000_000).toISOString() },
    sie: { creditsToday: 0, inputTokensToday: 0, outputTokensToday: 0, remaining: { inputTokens: 2_000_000, outputTokens: 200_000 } },
  });
  strictEqual(response.body.includes(secret), false);
});

test('the startup line says whether a token is configured and never prints it', () => {
  strictEqual(tokenNotice(true).includes('5,000'), true);
  strictEqual(tokenNotice(false).includes('60 API calls per hour'), true);
});

test('the server log never contains the configured token', async () => {
  const server = await startServer({ GITHUB_TOKEN: secret });
  await server.stop();
  const output = server.output();
  strictEqual(output.includes(secret), false);
  strictEqual(output.includes('GitHub token configured'), true);
});
