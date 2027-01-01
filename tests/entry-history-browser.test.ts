import { deepStrictEqual, match, ok, strictEqual } from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import { test } from 'node:test';
import { chromium } from 'playwright-core';
import { createApp } from '../src/server/app.ts';
import { openStore } from '../src/server/store/store.ts';
import { newVisitorId, visitorCookieName } from '../src/server/visitors/index.ts';
import { buildClient } from './support/workflow-app.ts';
import { createMergeRepo } from './support/merge-repo.ts';

test('entry history pages the visitor’s collection without importing or hiding older entries', async (t) => {
  const records = Array.from({ length: 7 }, (_, index) => ({
    owner: 'acme', name: `project-${index + 1}`, defaultBranch: 'main', status: 'ready', merges: [],
  }));
  const ids = records.map(({ owner, name }) => owner + '/' + name);
  const client = await buildClient();
  t.after(() => client.remove());
  const store = openStore(':memory:', records);
  const visitor = newVisitorId();
  for (const { owner, name } of records) store.add(visitor, owner, name);
  const app = createApp({ store, visitors: store, clientRoot: client.directory });
  t.after(async () => { await app.close(); store.close(); });
  let reads = 0, posts = 0;
  app.addHook('onRequest', async (request) => {
    if (request.url === '/api/repositories') {
      if (request.method === 'GET') reads++;
      if (request.method === 'POST') posts++;
    }
  });
  await app.listen({ host: '127.0.0.1', port: 0 });
  const origin = `http://127.0.0.1:${(app.server.address() as AddressInfo).port}`;
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const active = await browser.newContext({ viewport: { width: 1280, height: 720 }, reducedMotion: 'reduce' });
  await active.addCookies([{ name: visitorCookieName, value: visitor, url: origin }]);
  const page = await active.newPage();
  await page.goto(origin);
  const history = page.getByRole('region', { name: 'Previously opened' });
  const pager = history.getByRole('navigation', { name: 'Repository history pages' });
  const previous = pager.getByRole('button', { name: 'Previous repositories' });
  const next = pager.getByRole('button', { name: 'Next repositories' });
  const assertPage = async (indexes: string[]) => {
    await history.getByRole('button', { name: 'Remove ' + indexes[0], exact: true }).waitFor();
    const labels = await history.getByRole('button', { name: /^Remove acme\// }).evaluateAll((buttons) =>
      buttons.map(button => button.getAttribute('aria-label')?.replace(/^Remove /, '')));
    deepStrictEqual(labels, indexes);
  };

  await assertPage(ids.slice(0, 3));
  ok(await previous.isDisabled());
  await pager.getByText('1–3 of 7', { exact: true }).waitFor();
  await page.evaluate(() => document.fonts.ready);
  ok(await page.evaluate(() => {
    const footer = document.querySelector('footer')?.getBoundingClientRect();
    return !!footer && footer.bottom <= innerHeight + 1 && document.documentElement.scrollHeight <= innerHeight + 1;
  }), 'the credits and complete entry page fit the 720px-high desktop viewport');
  const readsAfterLoad = reads;
  await next.focus();
  await page.keyboard.press('Enter');
  await assertPage(ids.slice(3, 6));
  await next.click();
  await assertPage(ids.slice(6));
  ok(await next.isDisabled());
  strictEqual(reads, readsAfterLoad, 'paging uses the collection already loaded');
  strictEqual(posts, 0);

  // Removing the only entry on the last page reveals the preceding real entries.
  await history.getByRole('button', { name: 'Remove ' + ids[6], exact: true }).click();
  await assertPage(ids.slice(3, 6));
  await pager.getByText('4–6 of 6', { exact: true }).waitFor();
  ok(await next.isDisabled());
  strictEqual(store.members(visitor).size, 6);

  const header = page.getByRole('banner');
  const theme = header.getByRole('button', { name: /theme/i });
  const oldTheme = await page.locator('html').getAttribute('data-theme');
  ok(oldTheme === 'light' || oldTheme === 'dark');
  await theme.click();
  await page.waitForFunction((value) => document.documentElement.dataset.theme === value, oldTheme === 'light' ? 'dark' : 'light');
  match(await header.getByRole('link', { name: /GitHub/i }).getAttribute('href') ?? '', /^https:\/\/github\.com\/AnsariTazeem\/repo-master\/?$/);
  await assertPage(ids.slice(3, 6));
  await history.getByRole('button', { name: /^acme\/project-4/ }).click();
  await page.waitForURL(origin + '/r/' + ids[3]);

  // A cold deep link shows an explicit Open action, never another visitor's history.
  const newcomer = await browser.newPage();
  await newcomer.goto(origin + '/r/' + ids[0] + '/pull/70');
  await newcomer.getByRole('button', { name: 'Open PR #70' }).waitFor();
  await newcomer.getByText('Repositories you open appear here.').waitFor();
  strictEqual(await newcomer.getByRole('button', { name: /^Remove / }).count(), 0);
  strictEqual(posts, 0, 'no known repository open, theme change, pager, or cold link started an import');
});

test('merged PR pagination errors retain the selection and retry in the current search', async (t) => {
  const fixture = createMergeRepo(t, { 'src/change.ts': 'export const value = 1;' }, { 'src/change.ts': 'export const value = 2;' });
  const mergedAt = (number: number) => new Date(Date.UTC(2024, 0, 1, 0, number)).toISOString();
  const record = (number: number) => ({
    number, title: 'Feature PR ' + number, url: 'https://github.com/acme/app/pull/' + number,
    before: fixture.commits[0], landed: fixture.commits[1], mergedAt: mergedAt(number),
    basis: 'merge-commit' as const, status: 'ready' as const,
  });
  const repository = { ...fixture.repository([]), status: 'ready', branch: 'main', headRevision: fixture.commits[1],
    merges: Array.from({ length: 51 }, (_, index) => record(index + 2)) };
  const client = await buildClient();
  t.after(() => client.remove());
  const store = openStore(':memory:', [repository]);
  const id = store.legacyImportId('acme', 'app');
  ok(id !== undefined);
  store.saveImportCursor(id, 'main', {
    oldest: { number: 2, mergedAt: mergedAt(2) }, newest: { number: 52, mergedAt: mergedAt(52) }, exhausted: false,
  });
  const visitor = newVisitorId();
  store.add(visitor, 'acme', 'app');
  const app = createApp({ store, visitors: store, gitRoot: fixture.root, clientRoot: client.directory });
  t.after(async () => { await app.close(); store.close(); });
  await app.listen({ host: '127.0.0.1', port: 0 });
  const origin = 'http://127.0.0.1:' + (app.server.address() as AddressInfo).port;
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const context = await browser.newContext({ viewport: { width: 1366, height: 768 }, reducedMotion: 'reduce' });
  await context.addCookies([{ name: visitorCookieName, value: visitor, url: origin }]);
  const page = await context.newPage();
  page.setDefaultTimeout(30_000);
  let cursorReads = 0;
  let olderPosts = 0;
  let searchReads = 0;
  let releaseOld!: () => void;
  const oldRelease = new Promise<void>(resolve => { releaseOld = resolve; });
  await page.route('**/api/repositories/acme/app/merges?**', async (route) => {
    const params = new URL(route.request().url()).searchParams;
    if (!params.get('cursor')) return route.continue();
    const query = params.get('q') ?? '';
    if (!query) {
      cursorReads++;
      if (cursorReads === 1) return route.fulfill({ status: 503, json: { error: 'Temporarily unavailable' } });
    } else if (query === 'Feature') {
      searchReads++;
      if (searchReads === 1) {
        await oldRelease;
        return route.fulfill({ status: 503, json: { error: 'Temporarily unavailable' } });
      }
    }
    return route.continue();
  });
  await page.route('**/api/repositories/acme/app/merges/older', async (route) => {
    olderPosts++;
    if (olderPosts === 1) return route.fulfill({ status: 503, json: { error: 'Temporarily unavailable' } });
    // Model completion of the requested older import in the disposable store,
    // without starting an actual import worker or making upstream requests.
    store.saveMerge(id, record(1));
    store.saveImportCursor(id, 'main', {
      oldest: { number: 1, mergedAt: mergedAt(1) }, newest: { number: 52, mergedAt: mergedAt(52) }, exhausted: true,
    });
    return route.fulfill({ status: 202, json: {} });
  });
  try {
    await page.goto(origin + '/r/acme/app/pull/52/impact');
    const tab = page.getByRole('tab', { name: 'Merged PRs', exact: true });
    await tab.click();
    const panel = page.getByRole('tabpanel', { name: 'Merged PRs' });
    const alert = panel.getByRole('alert').filter({ hasText: 'Could not load more merged PRs. Try again.' });
    const selected = panel.getByRole('button', { name: /Feature PR 52/ });
    const more = panel.getByRole('button', { name: 'Load more', exact: true });
    const older = panel.getByRole('button', { name: 'Load older merges', exact: true });
    const search = panel.getByRole('searchbox', { name: 'Search merged PRs' });
    await panel.getByText('50 merged PRs loaded', { exact: true }).waitFor();
    await selected.waitFor();
    strictEqual(await selected.getAttribute('aria-pressed'), 'true');
    const selectedPath = new URL(page.url()).pathname;
    const impact = page.getByRole('region', { name: 'Report dock' }).getByRole('tab', { name: 'Impact', selected: true });
    await impact.waitFor();
    await more.click();
    await alert.waitFor();
    await panel.getByText('50 merged PRs loaded', { exact: true }).waitFor();
    strictEqual(await selected.getAttribute('aria-pressed'), 'true');
    strictEqual(new URL(page.url()).pathname, selectedPath);
    await more.click();
    await panel.getByText('51 merged PRs loaded', { exact: true }).waitFor();
    await alert.waitFor({ state: 'hidden' });
    strictEqual(cursorReads, 2, 'one cursor retry');
    strictEqual(await selected.getAttribute('aria-pressed'), 'true');

    await older.click();
    await alert.waitFor();
    await panel.getByText('51 merged PRs loaded', { exact: true }).waitFor();
    strictEqual(await selected.getAttribute('aria-pressed'), 'true');
    await older.click();
    await panel.getByText('52 merged PRs loaded', { exact: true }).waitFor();
    await alert.waitFor({ state: 'hidden' });
    strictEqual(olderPosts, 2, 'one explicit older-history retry');
    strictEqual(new URL(page.url()).pathname, selectedPath);

    await search.fill('Feature');
    await panel.getByText('50 merged PRs loaded for this search', { exact: true }).waitFor();
    await Promise.all([
      page.waitForRequest(request => {
        const params = new URL(request.url()).searchParams;
        return request.url().includes('/api/repositories/acme/app/merges?') && params.get('q') === 'Feature' && !!params.get('cursor');
      }),
      more.click(),
    ]);
    await search.fill('Feature PR 52');
    await panel.getByText('1 merged PRs loaded for this search', { exact: true }).waitFor();
    await search.fill('Feature');
    await panel.getByText('50 merged PRs loaded for this search', { exact: true }).waitFor();
    releaseOld();
    await more.waitFor();
    strictEqual(await alert.count(), 0, 'old search completion does not publish a stale failure');
    await more.click();
    await panel.getByText('52 merged PRs loaded for this search', { exact: true }).waitFor();
    strictEqual(searchReads, 2);
    strictEqual(await alert.count(), 0);
    strictEqual(new URL(page.url()).pathname, selectedPath);
    await impact.waitFor();
  } finally {
    releaseOld();
    await context.close();
  }
});
