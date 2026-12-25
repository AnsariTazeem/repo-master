import { strictEqual } from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import { test } from 'node:test';
import { chromium } from 'playwright-core';
import { createApp } from '../src/server/app.ts';
import { openStore } from '../src/server/store/store.ts';
import { createImportService } from '../src/server/jobs/import-service.ts';
import { createGithubClient } from '../src/server/repositories/github.ts';
import { mockGithubFetch } from './support/mock-github.ts';
import { createMergeRepo } from './support/merge-repo.ts';
import { buildClient } from './support/workflow-app.ts';

// Controlled response ordering, without replacing the app's transport or handlers.
function gate() {
  let resolve!: () => void;
  const promise = new Promise<void>(done => { resolve = done; });
  return { promise, resolve };
}

test('an immediate PR open keeps its collection when startup responses finish late', async (t) => {
  const repo = createMergeRepo(t, { 'app.ts': 'export const value = 1;' }, { 'app.ts': 'export const value = 2;' });
  const store = openStore(':memory:', [repo.repository([[7, 0, 1]])]);
  const github = createGithubClient({ fetch: mockGithubFetch({
    '/repos/acme/app': { name: 'app', private: false, default_branch: 'main', owner: { login: 'acme' } },
  }).fetch, token: '' });
  const imports = createImportService({ store, github, importer: { kick() {} }, gitRoot: repo.root });
  const client = await buildClient();
  const app = createApp({ store, github, imports, gitRoot: repo.root, clientRoot: client.directory, graph: store.graph, visitors: store });
  const list = gate(), health = gate();
  const gotList = gate(), gotHealth = gate();
  let firstList = true;
  app.addHook('onSend', async (request, _reply, payload) => {
    if (request.method === 'GET' && request.url === '/api/repositories' && firstList) {
      firstList = false;
      gotList.resolve();
      await list.promise;
    }
    if (request.url === '/api/health') { gotHealth.resolve(); await health.promise; }
    return payload;
  });
  await app.listen({ host: '127.0.0.1', port: 0 });
  const browser = await chromium.launch();
  t.after(async () => { list.resolve(); health.resolve(); await browser.close(); await app.close(); store.close(); client.remove(); });
  const page = await browser.newPage({ viewport: { width: 1366, height: 768 } });
  page.setDefaultTimeout(15000);
  // These optional helpers are absent in older browsers that support AbortController.
  await page.addInitScript(() => {
    Object.defineProperties(AbortSignal, { any: { value: undefined }, timeout: { value: undefined } });
  });
  const url = `http://127.0.0.1:${(app.server.address() as AddressInfo).port}`;
  await page.goto(url, { waitUntil: 'domcontentloaded' });
  await Promise.all([gotList.promise, gotHealth.promise]);
  const healthResponse = page.waitForResponse(r => new URL(r.url()).pathname === '/api/health');
  const accepted = page.waitForResponse(r => r.request().method() === 'POST' && new URL(r.url()).pathname === '/api/repositories');
  const collection = page.waitForResponse(r => r.request().method() === 'GET' && new URL(r.url()).pathname === '/api/repositories');
  const exact = page.waitForResponse(r => new URL(r.url()).pathname.endsWith('/merges/7'));
  await page.getByLabel(/Public GitHub URL/).fill('https://github.com/acme/app/pull/7');
  await page.getByRole('button', { name: 'Open PR #7' }).click();
  list.resolve();
  await (await collection).finished();
  strictEqual((await accepted).status(), 202);
  health.resolve();
  await (await healthResponse).finished();
  strictEqual((await exact).status(), 200, 'the accepted PR must still belong to the same collection');
  await page.getByRole('tab', { name: 'Overview' }).click();
  await page.locator('.overview-title').waitFor();
  await page.reload();
  await page.locator('.overview-title').waitFor();
});
