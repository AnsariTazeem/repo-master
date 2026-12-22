import { match, ok, strictEqual } from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import { after, before, test } from 'node:test';
import { chromium, type Browser } from 'playwright-core';
import { createApp } from '../src/server/app.ts';
import { buildClient } from './support/workflow-app.ts';

let app: ReturnType<typeof createApp>;
let origin: string;
let browser: Browser;
let client: Awaited<ReturnType<typeof buildClient>>;

before(async () => {
  client = await buildClient();
  app = createApp({ catalog: [], clientRoot: client.directory, gitRoot: client.directory });
  await app.listen({ host: '127.0.0.1', port: 0 });
  origin = `http://127.0.0.1:${(app.server.address() as AddressInfo).port}`;
  browser = await chromium.launch();
});

after(async () => {
  await browser?.close();
  await app?.close();
  client?.remove();
});

test('nested PR addresses serve the same built client and assets as the home page', async () => {
  const root = await app.inject('/');
  const deep = await app.inject('/r/Owner/Project/pull/20/diff?file=src%2Fspace+and%23hash.ts');
  strictEqual(root.statusCode, 200);
  strictEqual(deep.statusCode, 200);
  strictEqual(deep.payload, root.payload);
  const assets = [...deep.payload.matchAll(/(?:src|href)="(\/assets\/[^"]+)"/g)].map((match) => match[1]);
  for (const extension of ['.js', '.css']) {
    const path = assets.find((candidate) => candidate.endsWith(extension));
    ok(path, `the built entry point has a root-relative ${extension} asset`);
    const reply = await app.inject(path);
    strictEqual(reply.statusCode, 200);
    match(String(reply.headers['content-type']), extension === '.js' ? /javascript/ : /css/);
  }
});

test('the repository map shows an unavailable state when its branch revision cannot be resolved', async (context) => {
  for (const status of [200, 503]) {
    await context.test(`merge listing returns ${status}`, async () => {
      const page = await browser.newPage();
      try {
        await page.route('**/api/repositories', (route) => route.fulfill({
          json: { repositories: [{ id: 'owner/repository', owner: 'owner', name: 'repository', defaultBranch: 'main', status: 'ready' }] },
        }));
        await page.route('**/api/repositories/owner/repository/merges?**', (route) => route.fulfill({
          status,
          json: { merges: [], nextCursor: null, olderAvailable: false },
        }));
        await page.goto(`${origin}/r/owner/repository`);
        const map = page.locator('.map-area');
        await map.getByText('Repository map unavailable').waitFor();
        strictEqual(await page.getByRole('region', { name: 'Report dock' }).count(), 0);
        strictEqual(await page.getByRole('button', { name: 'Show report', exact: true }).count(), 0);
        strictEqual(await map.getByText('Reading the repository tree…').count(), 0);
      } finally {
        await page.close();
      }
    });
  }
});

test('the map waits for an active import before reporting an unavailable branch', async () => {
  const page = await browser.newPage();
  let repositoryStatus: 'importing' | 'partial' = 'importing';
  try {
    await page.route('**/api/repositories', (route) => route.fulfill({
      json: { repositories: [{ id: 'owner/repository', owner: 'owner', name: 'repository', defaultBranch: 'main', status: repositoryStatus }] },
    }));
    await page.route('**/api/repositories/owner/repository/merges?**', (route) => route.fulfill({
      status: 503,
      json: { error: 'Repository data unavailable' },
    }));
    await page.goto(`${origin}/r/owner/repository`);
    await page.getByText('The repository tree could not be loaded').waitFor();
    const map = page.locator('.map-area');
    strictEqual(await map.getByText('Reading the repository tree…').count(), 1);
    strictEqual(await map.getByText('Repository map unavailable').count(), 0);

    repositoryStatus = 'partial';
    await map.getByText('Repository map unavailable').waitFor();
  } finally {
    await page.close();
  }
});
