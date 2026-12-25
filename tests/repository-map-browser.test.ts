import { match, ok, strictEqual } from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import { after, before, test } from 'node:test';
import { chromium, type Browser } from 'playwright-core';
import { createApp } from '../src/server/app.ts';
import { buildClient } from './support/workflow-app.ts';
import { createMergeRepo } from './support/merge-repo.ts';
import { mockGithubFetch } from './support/mock-github.ts';
import { createGithubClient } from '../src/server/repositories/github.ts';
import { createImportService } from '../src/server/jobs/import-service.ts';
import { openStore } from '../src/server/store/store.ts';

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

test('a cold PR link waits for the package overlay rather than painting a neutral map', async (t) => {
  const fixture = createMergeRepo(t, { 'packages/core/index.ts': 'export const value = 1;' }, { 'packages/core/index.ts': 'export const value = 2;' });
  const store = openStore(':memory:', [fixture.repository([[7, 0, 1]])]);
  const github = createGithubClient({ token: '', fetch: mockGithubFetch({
    '/repos/acme/app': { name: 'app', private: false, default_branch: 'main', owner: { login: 'acme' } },
  }).fetch });
  const imports = createImportService({ store, github, importer: { kick() {} }, gitRoot: fixture.root });
  const server = createApp({ store, github, imports, gitRoot: fixture.root, clientRoot: client.directory, graph: store.graph, visitors: store, backgroundIndexing: true });
  await server.listen({host: '127.0.0.1', port: 0});
  t.after(async () => { await server.close(); store.close(); });
  const url = 'http://127.0.0.1:' + (server.server.address() as AddressInfo).port;
  // Delay the base response until the PR is already selected: this was the previously missed effect transition.
  for (const status of [200, 503]) {
    const context = await browser.newContext({ viewport: { width: 1366, height: 768 } });
    const page = await context.newPage();
    page.setDefaultTimeout(30_000);
    let enableBase!: () => void, enablePr!: () => void;
    const baseReady = new Promise<void>(resolve => { enableBase = resolve; });
    const prReady = new Promise<void>(resolve => { enablePr = resolve; });
    const requested: string[] = [];
    try {
      const added = await context.request.post(url + '/api/repositories', { data: { url: 'https://github.com/acme/app' } });
      strictEqual(added.ok(), true);
      await page.route('**/map?**', async (route) => {
        const query = new URL(route.request().url()).searchParams;
        const number = query.get('merge');
        requested.push(number ?? 'base');
        await (number ? prReady : baseReady);
        const pkg = { id: 'packages/core', label: 'Core', kind: 'package', fileCount: 20_221 };
        await route.fulfill(number && status === 503 ? { status, json: { error: 'Unavailable for this test' } } : { json: {
          repository: 'acme/app', revision: query.get('revision'), totalFiles: 20_221, totalPackages: 1,
          edges: [], nodes: [number ? { ...pkg, role: 'changed', highlighted: true, changedFiles: 6 } : pkg],
        } });
      });
      await page.goto(url + '/r/acme/app/pull/7');
      await page.getByRole('region', { name: 'Report dock' }).waitFor();
      enableBase();
      await page.getByText('Reading PR package changes…').first().waitFor();
      strictEqual(await page.locator('.package-map').count(), 0, 'pending overlay never presents an unmarked package as neutral');
      enablePr();
      if (status === 200) {
        await page.getByRole('button', { name: /Core, package .*6 changed files/ }).waitFor();
        strictEqual(await page.locator('.package-map [data-role="changed"]').count(), 1);
      } else {
        await page.getByText('PR package highlights unavailable').waitFor();
        strictEqual(await page.locator('.package-map').count(), 0, 'failed overlay is not an unmarked map');
      }
      ok(requested.indexOf('base') >= 0 && requested.indexOf('7') > requested.indexOf('base'), 'requested the scoped package map after the base map');
    } finally {
      enableBase(); enablePr();
      await context.close();
    }
  }
});
