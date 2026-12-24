// The PR report loads independently from map data and reopens from its revision cache.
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
const isBaseMap = (url: URL) => url.pathname === '/api/repositories/RocketChat/Rocket.Chat/map' && !url.searchParams.has('merge');

test('opening a merged PR shows its files without waiting for the map or summary, and reopens from cache', async () => {
  const page = await (await browser.newContext({ viewport: { width: 1440, height: 900 } })).newPage();
  page.setDefaultTimeout(viewCeilingMs);
  const views: string[] = [];
  page.on('request', (request: any) => isView(request.url()) && views.push(new URL(request.url()).pathname));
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

  // The revision map is shared between Explorer and a PR. Hold its initial read
  // before navigation: opening a PR must not need a second map request.
  let releaseMap!: () => void;
  const allowMap = new Promise<void>((resolve) => { releaseMap = resolve; });
  await page.route(isBaseMap, async (route: any) => {
    await allowMap;
    await route.continue();
  });
  const mapRequested = page.waitForRequest((req: any) => isBaseMap(new URL(req.url())), { timeout: viewCeilingMs });

  await page.goto(app.url);
  await page.getByLabel('Public GitHub URL').fill('https://github.com/RocketChat/Rocket.Chat');
  await page.getByRole('button', { name: 'Open repository', exact: true }).click();
  await page.getByRole('complementary', { name: 'Repository navigation' }).getByRole('button', { name: 'apps', exact: true }).waitFor();
  await page.getByRole('tab', { name: 'Merged PRs' }).click();
  const open = async (number: number) => {
    await page.getByPlaceholder('PR number, title or author').fill(String(number));
    await page.getByRole('button', { name: new RegExp(`#${number}`) }).click();
  };
  // Wait for the view response itself rather than a fixed interface state.
  const answered = page.waitForResponse((response: any) => isView(response.url()), { timeout: viewCeilingMs });
  await open(40991);
  const [viewResponse] = await Promise.all([answered, mapRequested]);
  strictEqual(viewResponse.status(), 200);

  const slot = page.locator('.summary-slot');
  await slot.waitFor({ timeout: viewCeilingMs });
  // The computed overview is on screen while the summary is pending.
  await page.locator('.overview-group').first().waitFor({ timeout: viewCeilingMs });
  ok(await slot.isVisible(), 'the summary slot is held while the summary is pending');
  await page.getByText('Reworks how rooms open.').waitFor({ timeout: viewCeilingMs });
  strictEqual(await slot.count(), 0);

  const report = page.getByRole('region', { name: 'Report dock' });
  await report.getByRole('tab', { name: 'Overview', selected: true }).waitFor();
  strictEqual(new URL(page.url()).pathname, '/r/RocketChat/Rocket.Chat/pull/40991', 'the history entry opens a shareable PR Overview');
  strictEqual(await page.locator('.map3d[data-ready="true"][data-highlight="true"]').count(), 0,
    'the report and written summary are available while the requested map is still blocked');
  releaseMap();
  await page.locator('.map3d[data-ready="true"][data-highlight="true"]').waitFor();
  await report.getByText('Reworks how rooms open.').waitFor();

  // Go back to the repository and open the merge again: the finished view is remembered.
  await page.getByRole('tab', { name: 'Explorer', exact: true }).click();
  await page.getByRole('complementary', { name: 'Repository navigation' }).getByRole('button', { name: 'Back to repository' }).click();
  await page.getByRole('tab', { name: 'Merged PRs' }).click();
  const before = views.length;
  await open(40991);
  await page.getByText('Reworks how rooms open.').waitFor({ timeout: viewCeilingMs });
  await page.waitForTimeout(500);
  strictEqual(views.length, before, 'reopening makes no request for that merge');
  await page.context().close();
});
