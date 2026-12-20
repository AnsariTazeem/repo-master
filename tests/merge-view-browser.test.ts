// Browser check of the merge view: parallel requests, files before the summary, and no request on reopening.
import { fixtureGitRoot } from './support/repository-fixtures.ts';
import { ok, strictEqual } from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { chromium, request } from 'playwright-core';
import { buildClient, startWorkflowApp, type WorkflowApp } from './support/workflow-app.ts';

const viewCeilingMs = 60_000;
let app: WorkflowApp;
let removeClient: () => void;
let browser: any;
const hostedKey = process.env.SIE_API_KEY;
before(async () => {
  delete process.env.SIE_API_KEY;
  const client = await buildClient();
  removeClient = client.remove;
  app = await startWorkflowApp(client.directory, fixtureGitRoot);
  browser = await chromium.launch();
  // The first view of a merge indexes both revisions, which takes many seconds on a busy machine. Warm the
  // revision-keyed view as another visitor so the page below measures how it loads the view, not indexing time.
  const warm = await request.newContext({ baseURL: app.url, timeout: viewCeilingMs });
  strictEqual((await warm.post('/api/repositories', { data: { url: 'https://github.com/RocketChat/Rocket.Chat' } })).ok(), true);
  strictEqual((await warm.get('/api/repositories/RocketChat/Rocket.Chat/merges/40991/view')).status(), 200);
  await warm.dispose();
});
after(async () => {
  if (hostedKey !== undefined) process.env.SIE_API_KEY = hostedKey;
  await browser?.close();
  await app?.close();
  removeClient?.();
});

const isView = (url: string) => /\/merges\/\d+\/view$/.test(new URL(url).pathname);
const isTree = (url: string) => new URL(url).pathname.endsWith('/tree') || new URL(url).pathname.endsWith('/map');

test('opening a merged PR requests the view and the tree together, shows the files before the summary and reopens without a request', async () => {
  const page = await (await browser.newContext({ viewport: { width: 1440, height: 900 } })).newPage();
  page.setDefaultTimeout(viewCeilingMs);
  const events: string[] = [];
  page.on('request', (request: any) => {
    if (isView(request.url())) events.push('view:start');
    else if (isTree(request.url())) events.push('tree:start');
  });
  page.on('requestfinished', (request: any) => {
    if (isView(request.url())) events.push('view:end');
    else if (isTree(request.url())) events.push('tree:end');
  });
  const views: string[] = [];
  page.on('request', (request: any) => isView(request.url()) && views.push(new URL(request.url()).pathname));
  // Deeper tree levels wait until the first view request starts, so the tree is still loading while the view is in flight.
  let viewStarted!: () => void;
  const viewRequested = new Promise<void>((resolve) => (viewStarted = resolve));
  page.on('request', (request: any) => isView(request.url()) && viewStarted());
  await page.route(
    (url: URL) => url.pathname.endsWith('/tree') && url.searchParams.has('path'),
    async (route: any) => {
      await viewRequested;
      await route.continue();
    },
  );

  // The first answer for each merge reports the summary as still being written; later answers carry it.
  const held = new Set<string>();
  await page.route('**/merges/*/view', async (route: any) => {
    const response = await route.fetch({ timeout: viewCeilingMs });
    const body = await response.json();
    const path = new URL(route.request().url()).pathname;
    if (!held.has(path)) {
      held.add(path);
      await new Promise((resolve) => setTimeout(resolve, 600));
      return route.fulfill({ response, json: { ...body, summary: { state: 'pending' } } });
    }
    return route.fulfill({
      response,
      json: {
        ...body,
        summary: { state: 'ready', model: 'm', generatedAt: new Date().toISOString(), cached: false, summary: { summary: 'Reworks how rooms open.', facts: [], risk: { level: 'low', reasons: ['Small change.'] }, downstream: [] } },
      },
    });
  });

  await page.goto(app.url);
  await page.getByLabel('Public GitHub URL').fill('https://github.com/RocketChat/Rocket.Chat');
  await page.getByRole('button', { name: 'Open repository', exact: true }).click();
  await page.getByRole('complementary', { name: 'Repository navigation' }).getByRole('button', { name: 'apps', exact: true }).waitFor();
  await page.getByRole('tab', { name: 'Merged PRs' }).click();
  events.length = 0;
  const open = async (number: number) => {
    await page.getByPlaceholder('PR number, title or author').fill(String(number));
    await page.getByRole('button', { name: new RegExp(`#${number}`) }).click();
  };
  // Wait for the view response itself rather than a fixed interface state.
  const answered = page.waitForResponse((response: any) => isView(response.url()), { timeout: viewCeilingMs });
  await open(40991);
  const viewResponse = await answered;
  strictEqual(viewResponse.status(), 200);

  const slot = page.locator('.summary-slot');
  await slot.waitFor({ timeout: viewCeilingMs });
  // The computed overview is on screen while the summary is pending.
  await page.locator('.overview-group').first().waitFor({ timeout: viewCeilingMs });
  ok(await slot.isVisible(), 'the summary slot is held while the summary is pending');
  await page.getByText('Reworks how rooms open.').waitFor({ timeout: viewCeilingMs });
  strictEqual(await slot.count(), 0);

  const viewStart = events.indexOf('view:start');
  const viewEnd = events.indexOf('view:end', viewStart);
  ok(viewStart >= 0 && viewEnd > viewStart, 'the view is requested and answered');
  const during = events.slice(viewStart, viewEnd);
  ok(during.some((event) => event.startsWith('tree:')), `a tree request is in flight while the view is: ${events.join(' ')}`);

  // Go back to the repository and open the merge again: the finished view is remembered.
  await page.getByRole('button', { name: /Back to repository/ }).click();
  await page.getByRole('tab', { name: 'Merged PRs' }).click();
  const before = views.length;
  await open(40991);
  await page.getByText('Reworks how rooms open.').waitFor({ timeout: viewCeilingMs });
  await page.waitForTimeout(500);
  strictEqual(views.length, before, 'reopening makes no request for that merge');
  await page.context().close();
});
