import { deepStrictEqual, match, ok, strictEqual } from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import { test } from 'node:test';
import { chromium } from 'playwright-core';
import { createApp } from '../src/server/app.ts';
import { openStore } from '../src/server/store/store.ts';
import { newVisitorId, visitorCookieName } from '../src/server/visitors/index.ts';
import { buildClient } from './support/workflow-app.ts';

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
