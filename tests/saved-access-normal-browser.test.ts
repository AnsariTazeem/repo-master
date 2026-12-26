import { equal, ok } from 'node:assert/strict';
import { test } from 'node:test';
import { chromium } from 'playwright-core';
import { visitorCookieName } from '../src/server/visitors/index.ts';
import { buildClient } from './support/workflow-app.ts';
import { savedAccessFixture, collection, access, expiredMarker, oldText } from './support/saved-access-fixture.ts';

test('ordinary launcher requires explicit reimport and verification, and removes expired report content', { timeout: 150_000 }, async t => {
  const key = process.env.SIE_API_KEY;
  delete process.env.SIE_API_KEY;
  t.after(() => { if (key !== undefined) process.env.SIE_API_KEY = key; else delete process.env.SIE_API_KEY; });
  const client = await buildClient();
  t.after(() => client.remove());
  const f = await savedAccessFixture(t, { clientRoot: client.directory });
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const posts: Array<{ path: string; body: unknown }> = [];
  const context = await browser.newContext({ viewport: { width: 1366, height: 768 }, reducedMotion: 'reduce' });
  await context.addCookies([{ name: visitorCookieName, value: f.visitor.owner, url: f.origin }]);
  await context.route('**/*', route => new URL(route.request().url()).origin === f.origin ? route.continue() : route.abort());
  const page = await context.newPage();
  page.setDefaultTimeout(30_000);
  page.on('request', request => {
    if (request.method() === 'POST' && new URL(request.url()).origin === f.origin) {
      posts.push({ path: new URL(request.url()).pathname, body: request.postDataJSON() });
    }
  });
  await page.clock.install();
  await page.goto(f.origin + '/r/acme/widgets/pull/3/diff?file=' + expiredMarker);
  const history = page.getByRole('region', { name: 'Previously opened' });
  const reimport = history.getByRole('button', { name: 'Reimport acme/widgets' });
  await reimport.waitFor();
  equal(await page.getByText(oldText, { exact: true }).count(), 0);
  equal(await page.locator('.overview-title').count(), 0);
  equal(posts.length, 0, 'a saved deep link cannot automatically verify or reimport');
  equal(f.anonymous.calls.length, 0);

  // Reimport the saved address rather than the retired PR number, which the new remote need not contain.
  await page.goto(f.origin);
  await reimport.waitFor();
  const accepted = page.waitForResponse(r => new URL(r.url()).pathname === collection && r.request().method() === 'POST');
  await reimport.click();
  const acceptedResponse = await accepted;
  equal(acceptedResponse.status(), 202);
  const action = posts.find(item => item.path === collection);
  ok(action);
  equal((action.body as { reimport?: boolean }).reimport, true);
  ok(await f.worker.runOnce());
  equal(f.fetches(), 1);
  await page.goto(f.origin + '/r/acme/widgets/pull/7');
  await page.locator('.overview-title').waitFor();
  equal(await page.getByText(oldText, { exact: true }).count(), 0);

  const other = await browser.newContext({ viewport: { width: 1280, height: 720 }, reducedMotion: 'reduce' });
  await other.addCookies([{ name: visitorCookieName, value: f.visitor.otherSaved, url: f.origin }]);
  await other.route('**/*', route => new URL(route.request().url()).origin === f.origin ? route.continue() : route.abort());
  const otherPage = await other.newPage();
  await otherPage.goto(f.origin + '/r/acme/widgets/pull/7');
  await otherPage.getByRole('button', { name: 'Reimport acme/widgets' }).waitFor();
  equal(await otherPage.locator('.overview-title').count(), 0, 'an unrelated saved address never joins a fresh artifact');
  await other.close();

  const beforeExpiry = posts.length;
  f.advance();
  await page.clock.fastForward(60_001);
  const verify = page.getByRole('region', { name: 'Previously opened' }).getByRole('button', { name: 'Verify acme/widgets' });
  await verify.waitFor();
  equal(await page.locator('.overview-title').count(), 0, 'expired cached views must be unmounted without a refresh');
  equal(posts.length, beforeExpiry, 'expiry does not spend proof quota without a user action');

  f.serve('denied');
  const verification = page.waitForResponse(r => new URL(r.url()).pathname === access && r.request().method() === 'POST');
  await verify.click();
  equal((await verification).status(), 409);
  await page.getByRole('region', { name: 'Previously opened' }).getByRole('button', { name: 'Reimport acme/widgets' }).waitFor();
  equal(await page.locator('.overview-title').count(), 0);
  equal(f.standard.calls.length, 0);
  await context.close();
});
