import { deepStrictEqual, strictEqual } from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createApp } from '../src/server/app.ts';
import { createGithubClient, tokenNotice } from '../src/server/repositories/github.ts';
import { mockGithubFetch } from './support/mock-github.ts';

const secret = 'ghp_health_secret_456';

test('health reports the token state and the latest rate limit without the token', async (context) => {
  const { fetch } = mockGithubFetch({
    '/repos/acme/widgets': {
      headers: { 'x-ratelimit-remaining': '4990', 'x-ratelimit-reset': '4000000000' },
      body: { name: 'widgets', private: false, default_branch: 'main', owner: { login: 'acme' } },
    },
  });
  const github = createGithubClient({ fetch, token: secret });
  const app = createApp({ github });
  context.after(() => app.close());

  deepStrictEqual((await app.inject('/api/health')).json().github, { authenticated: true, remaining: null, resetAt: null });
  await github.repository('acme', 'widgets');
  const response = await app.inject('/api/health');
  deepStrictEqual(response.json(), {
    status: 'ok',
    github: { authenticated: true, remaining: 4990, resetAt: new Date(4_000_000_000_000).toISOString() },
  });
  strictEqual(response.body.includes(secret), false);
});

test('the startup line says whether a token is configured and never prints it', () => {
  strictEqual(tokenNotice(true).includes('5,000'), true);
  strictEqual(tokenNotice(false).includes('60 API calls per hour'), true);
});

test('the server log never contains the configured token', async (context) => {
  const directory = mkdtempSync(join(tmpdir(), 'repo-master-start-'));
  context.after(() => rmSync(directory, { recursive: true, force: true }));
  const child = spawn(process.execPath, ['src/server/main.ts'], {
    env: {
      ...process.env,
      GITHUB_TOKEN: secret,
      PORT: '0',
      REPO_MASTER_DATA: join(directory, 'data.db'),
      REPO_MASTER_GIT_ROOT: join(directory, 'git'),
      REPO_MASTER_WORKERS: '0',
    },
  });
  let output = '';
  child.stdout.on('data', (chunk) => (output += chunk));
  child.stderr.on('data', (chunk) => (output += chunk));
  const started = new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`server did not start: ${output}`)), 15_000);
    child.stdout.on('data', () => {
      if (output.includes('GitHub token configured')) {
        clearTimeout(timer);
        resolve();
      }
    });
  });
  try {
    await started;
  } finally {
    child.kill();
    await new Promise((resolve) => child.once('close', resolve));
  }
  strictEqual(output.includes(secret), false);
  strictEqual(output.includes('GitHub token configured'), true);
});
