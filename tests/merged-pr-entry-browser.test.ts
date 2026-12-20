import { deepStrictEqual, match, ok, strictEqual } from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import { test } from 'node:test';
import { chromium, type Page } from 'playwright-core';
import { createApp } from '../src/server/app.ts';
import { createImportService } from '../src/server/jobs/import-service.ts';
import { createIndexWorker } from '../src/server/jobs/index-worker.ts';
import { createGithubClient } from '../src/server/repositories/github.ts';
import { openStore } from '../src/server/store/store.ts';
import { createMergeRepo } from './support/merge-repo.ts';
import { mockGithubFetch } from './support/mock-github.ts';
import { buildClient } from './support/workflow-app.ts';

const ownerUrl = 'https://github.com/acme/app';
const validator = 'export function validName(name: string) {\n  return name.length >= 0;\n}\n';
const consumer = "import { validName } from './validate';\nexport function Checkout() {\n  return validName('order');\n}\n";

async function submit(page: Page, value: string) {
  await page.getByLabel(/Public GitHub URL/).fill(value);
  await page.locator('form button[type=submit]').click();
}

test('a pasted GitHub PR opens its own evidence, without replacing the repository workflow', async (ctx) => {
  const repo = createMergeRepo(ctx,
    { 'validate.ts': validator, 'checkout.ts': consumer },
    { 'validate.ts': validator.replace('>= 0', '> 0') },
    { 'guide.md': 'A different PR.\n' },
  );
  const [before, landed] = repo.commits;
  const catalog = repo.repository([[7, 0, 1], [17, 1, 2]]);
  const store = openStore(':memory:', [catalog]);
  const mocked = mockGithubFetch({
    '/repos/acme/app': { name: 'app', default_branch: 'main', owner: { login: 'acme' } },
    '/repos/acme/app/pulls/8': { number: 8, state: 'open', merged_at: null },
  });
  const github = createGithubClient({ fetch: mocked.fetch, token: '' });
  const imports = createImportService({ store, github, importer: { kick() {} }, gitRoot: repo.root });
  const client = await buildClient();
  const app = createApp({ store, gitRoot: repo.root, clientRoot: client.directory, imports, github, graph: store.graph, visitors: store, backgroundIndexing: true });
  await app.listen({ host: '127.0.0.1', port: 0 });
  ctx.after(async () => { await app.close(); store.close(); client.remove(); });
  const origin = `http://127.0.0.1:${(app.server.address() as AddressInfo).port}`;
  const browser = await chromium.launch();
  ctx.after(() => browser.close());

  await ctx.test('pending → real changed-file diff → pinned call-site evidence', async (sub) => {
    const { repositoryId } = store.enqueueImport({ owner: 'acme', name: 'app', defaultBranch: 'main' }, 0);
    store.enqueueIndex(repositoryId, 7, 0);
    const page = await browser.newPage({ viewport: { width: 1366, height: 768 }, reducedMotion: 'reduce' });
    sub.after(() => page.close());
    const errors: string[] = [];
    const sourceUrls: URL[] = [];
    const readViews: string[] = [];
    page.on('pageerror', (e) => errors.push(String(e)));
    page.on('request', (r) => {
      const url = new URL(r.url());
      if (url.pathname.endsWith('/source')) sourceUrls.push(url);
      if (url.pathname.endsWith('/view')) readViews.push(url.pathname);
    });
    await page.goto(origin);
    await submit(page, `${ownerUrl}/pull/7`);
    await page.waitForURL((url) => url.searchParams.get('merge') === '7');
    await page.getByRole('tab', { name: 'Merged PRs', selected: true }).waitFor();
    const dock = page.getByRole('region', { name: 'Report dock' });
    await dock.getByRole('tab', { name: 'Impact', selected: true }).waitFor();
    await dock.locator('[data-indexing]').waitFor();
    strictEqual(await dock.locator('.impact-summary').count(), 0, 'pending impact is not presented as a completed report');
    await dock.getByRole('tab', { name: 'Diff' }).click();
    await dock.getByRole('button', { name: /validate\.ts/ }).first().click();
    await dock.getByText('return name.length > 0;', { exact: false }).first().waitFor();
    // Let the real indexing job complete while the reader is looking at the patch.
    const ready = page.waitForResponse(async r => {
      if (!r.ok() || !new URL(r.url()).pathname.endsWith('/merges/7/view')) return false;
      return (await r.json()).impact?.state === 'available';
    });
    await createIndexWorker({ store, gitRoot: repo.root }).drain();
    await ready;
    await dock.getByRole('tab', { name: 'Diff', selected: true }).waitFor();
    await dock.getByRole('tab', { name: 'Impact' }).click();
    await dock.getByRole('button', { name: 'Show evidence for Checkout', exact: true }).click();
    const evidence = dock.getByRole('region', { name: 'Impact evidence for Checkout' });
    await evidence.getByText("return validName('order');", { exact: false }).waitFor();
    const source = sourceUrls.find((url) => url.searchParams.get('path') === 'checkout.ts');
    ok(source, 'the proof loads the call site, not just the changed file');
    strictEqual(source.searchParams.get('revision'), landed);
    const links = await evidence.getByRole('link').evaluateAll(nodes => nodes.map(n => (n as HTMLAnchorElement).href));
    ok(links.includes(`${ownerUrl}/blob/${landed}/checkout.ts#L3`), 'call site link is pinned to the selected PR, not HEAD');
    ok(links.some(href => href.startsWith(`${ownerUrl}/blob/${before}/validate.ts#L`)), 'the changed lines include the before side');
    ok(links.some(href => href.startsWith(`${ownerUrl}/blob/${landed}/validate.ts#L`)), 'the changed lines include the landed side');
    strictEqual(readViews.includes('/api/repositories/acme/app/merges/17/view'), false, 'no fallback to the newer PR');
    const target = page.url();
    await page.reload();
    await dock.getByRole('tab', { name: 'Impact', selected: true }).waitFor();
    await dock.getByRole('tab', { name: 'Diff' }).click();
    await page.goBack();
    await dock.getByRole('tab', { name: 'Impact', selected: true }).waitFor();
    strictEqual(page.url(), target);
    await page.goForward();
    await dock.getByRole('tab', { name: 'Diff', selected: true }).waitFor();
    strictEqual(new URL(page.url()).searchParams.get('merge'), '7');
    deepStrictEqual(errors, []);
  });

  await ctx.test('an unmerged pull request returns a clear explanation instead of a workspace', async (sub) => {
    const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
    sub.after(() => page.close());
    await page.goto(origin);
    await submit(page, `${ownerUrl}/pull/8`);
    const error = page.getByRole('alert');
    await error.waitFor();
    match(await error.innerText(), /not (?:been )?merged|unmerged|only merged|hasn.t (?:been )?merged/i);
    strictEqual(new URL(page.url()).searchParams.get('merge'), null);
    strictEqual(await page.getByRole('region', { name: 'Report dock' }).count(), 0);
  });

  await ctx.test('a regular repository URL still opens Explorer with no PR selected', async (sub) => {
    const page = await browser.newPage();
    sub.after(() => page.close());
    await page.goto(origin);
    await submit(page, ownerUrl);
    await page.getByRole('tab', { name: 'Explorer', selected: true }).waitFor();
    strictEqual(new URL(page.url()).searchParams.get('merge'), null);
    strictEqual(await page.getByRole('region', { name: 'Report dock' }).count(), 0);
  });
});
