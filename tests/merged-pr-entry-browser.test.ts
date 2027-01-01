import { deepStrictEqual, doesNotMatch, match, ok, strictEqual } from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import { test } from 'node:test';
import { chromium, type Locator, type Page } from 'playwright-core';
import { createApp } from '../src/server/app.ts';
import { createImportService } from '../src/server/jobs/import-service.ts';
import { createIndexWorker } from '../src/server/jobs/index-worker.ts';
import { createGithubClient } from '../src/server/repositories/github.ts';
import { openStore } from '../src/server/store/store.ts';
import { createMergeRepo } from './support/merge-repo.ts';
import { mockGithubFetch } from './support/mock-github.ts';
import { waitForReportHeight } from './support/report-dock.ts';
import { buildClient } from './support/workflow-app.ts';

const ownerUrl = 'https://github.com/acme/app';
const validator = 'export function validName(name: string) {\n  return name.length >= 0;\n}\n';
const consumer = "import { validName } from './validate';\nexport function Checkout() {\n  return validName('order');\n}\n";

async function submit(page: Page, value: string) {
  await page.getByLabel(/Public GitHub URL/).fill(value);
  await page.locator('form button[type=submit]').click();
}

async function verifySummaryWidths(page: Page, summary: Locator, verify: () => Promise<void>) {
  for (const viewport of [{ width: 1366, height: 768 }, { width: 320, height: 740 }]) {
    await page.setViewportSize(viewport);
    await verify();
    for (const row of await summary.locator('[data-report-row]').all()) {
      ok(await row.evaluate(el => el.scrollWidth <= el.clientWidth + 1), `report row fits at ${viewport.width}px`);
    }
  }
}

test('a pasted GitHub PR opens its own evidence, without replacing the repository workflow', async (ctx) => {
  const repo = createMergeRepo(ctx,
    { 'validate.ts': validator, 'checkout.ts': consumer, 'theme.css': 'body { color: blue; }\n',
      'shell.ts': "import { Checkout } from './checkout';\nexport function submitCart() { return Checkout(); }\n",
      'preview.ts': "import './theme.css';\n", 'tests/order.test.ts': "import { validName } from '../validate';\nexport function checkOrder() { return validName('sample'); }\n",
      'standalone.ts': 'export function standalone() { return 1; }\n' },
    { 'validate.ts': validator.replace('>= 0', '> 0'), 'theme.css': 'body { color: green; }\n', 'engine.kt': 'fun tick() = 1\n' },
    { 'engine.kt': 'fun tick() = 2\n' },
    { 'standalone.ts': 'export function standalone() { return 2; }\n' },
    { 'src/measure + 50%.ts': 'export const percent = 50;\n' },
  );
  const [before, landed] = repo.commits;
  const catalog = repo.repository([[7, 0, 1], [17, 1, 2], [18, 2, 3], [19, 3, 4]]);
  catalog.merges.find(merge => merge.number === 17)!.basis = 'submitted-patch';
  const store = openStore(':memory:', [catalog]);
  const mocked = mockGithubFetch({
    '/repos/acme/app': { name: 'app', private: false, default_branch: 'main', owner: { login: 'acme' } },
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
    await page.waitForURL(`${origin}/r/acme/app/pull/7/impact`);
    await page.getByRole('tab', { name: 'Merged PRs', selected: true }).waitFor();
    const dock = page.getByRole('region', { name: 'Report dock' });
    await dock.getByRole('tab', { name: 'Impact', selected: true }).waitFor();
    await dock.locator('[data-indexing]').waitFor();
    await page.getByRole('region', { name: 'Map', exact: true }).waitFor();
    const pending = dock.locator('[data-indexing]');
    match(await pending.innerText(), /checking what depends/i);
    doesNotMatch(await dock.innerText(), /no (?:possible )?dependents found|0 (?:possible )?dependents/i, 'an unfinished search cannot report a result');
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
    await dock.getByText('return name.length > 0;', { exact: false }).first().waitFor();
    await dock.getByRole('tab', { name: 'Impact' }).click();
    const row = (key: string) => dock.locator(`[data-report-row="${key}"]`);
    await row('changed').getByRole('heading', { name: 'Changed', exact: true }).waitFor();
    match(await row('changed').innerText(), /3 (?:changed )?files/i);
    await row('affected').getByRole('heading', { name: 'May be affected', exact: true }).waitFor();
    await verifySummaryWidths(page, dock.getByRole('region', { name: 'Impact summary' }), async () => {
      strictEqual(await row('affected').locator('[data-count=direct-symbols]').innerText(), '2');
      strictEqual(await row('affected').locator('[data-count=indirect-symbols]').innerText(), '1');
      strictEqual(await row('affected').locator('[data-count=file-references]').innerText(), '1');
      await dock.getByText('Runtime behavior not tested.', { exact: true }).waitFor();
    });
    await page.setViewportSize({ width: 1366, height: 768 });
    await row('affected').getByRole('button', { name: 'View evidence paths' }).click();
    strictEqual(await page.evaluate(() => document.activeElement?.textContent), 'Evidence paths');
    await row('unassessed').getByRole('heading', { name: 'Not assessed', exact: true }).waitFor();
    match(await row('unassessed').innerText(), /language|unsupported|not support/i, 'the excluded Kotlin file has an actual coverage reason');
    await row('unassessed').getByText('View coverage details', { exact: true }).click();
    await row('unassessed').getByRole('list', { name: 'Coverage limits' }).getByText('engine.kt', { exact: true }).waitFor();
    await row('changed').getByRole('button', { name: 'View changed files' }).click();
    await dock.getByRole('tab', { name: 'Diff', selected: true }).waitFor();
    await dock.getByRole('tab', { name: 'Impact' }).click();
    await dock.getByRole('button', { name: 'Show evidence for Checkout in checkout.ts', exact: true }).click();
    const evidence = dock.getByRole('region', { name: 'Impact evidence for Checkout' });
    await evidence.getByText("return validName('order');", { exact: false }).waitFor();
    await evidence.getByText('Call in source', { exact: true }).first().waitFor();
    await evidence.getByRole('heading', { name: 'Suggested checks' }).waitFor();
    match(await evidence.innerText(), /No CI results checked/i);
    const source = sourceUrls.find((url) => url.searchParams.get('path') === 'checkout.ts');
    ok(source, 'the proof loads the call site, not just the changed file');
    strictEqual(source.searchParams.get('revision'), landed);
    const links = await evidence.getByRole('link').evaluateAll(nodes => nodes.map(n => (n as HTMLAnchorElement).href));
    ok(links.includes(`${ownerUrl}/blob/${landed}/checkout.ts#L3`), 'call site link is pinned to the selected PR, not HEAD');
    ok(links.some(href => href.startsWith(`${ownerUrl}/blob/${before}/validate.ts#L`)), 'the changed lines include the before side');
    ok(links.some(href => href.startsWith(`${ownerUrl}/blob/${landed}/validate.ts#L`)), 'the changed lines include the landed side');
    const showIndirect = dock.getByRole('button', { name: 'Show evidence for submitCart in shell.ts', exact: true });
    await showIndirect.focus();
    await page.keyboard.press('Enter');
    const indirect = dock.getByRole('region', { name: 'Impact evidence for submitCart' });
    await indirect.getByText('return Checkout();', { exact: false }).first().waitFor();
    await dock.getByRole('button', { name: 'Show evidence for checkOrder in tests/order.test.ts', exact: true }).click();
    const testFile = dock.getByRole('region', { name: 'Impact evidence for checkOrder' });
    await testFile.getByRole('heading', { name: 'Suggested checks' }).waitFor();
    const suggestion = testFile.getByRole('region', { name: 'Suggested checks' });
    strictEqual(await suggestion.getByRole('link', { name: 'tests/order.test.ts:2', exact: true }).getAttribute('href'), `${ownerUrl}/blob/${landed}/tests/order.test.ts#L2`);
    match(await testFile.innerText(), /No CI results checked/i);
    doesNotMatch(await testFile.innerText(), /tests? (?:passed|failed)|verified by CI/i);

    await page.setViewportSize({ width: 375, height: 812 });
    await dock.getByRole('button', { name: 'Show evidence for preview.ts in preview.ts', exact: true }).click();
    const file = dock.getByRole('region', { name: 'Impact evidence for preview.ts' });
    await file.getByText('File reference only', { exact: true }).first().waitFor();
    await file.getByText("import './theme.css';", { exact: false }).first().waitFor();
    await file.getByRole('link', { name: 'Open source on GitHub' }).waitFor();
    strictEqual(await file.getByRole('link', { name: 'Open source on GitHub' }).getAttribute('href'), `${ownerUrl}/blob/${landed}/preview.ts#L1`);
    doesNotMatch(await file.innerText(), /Call in source|symbol call|runtime failure confirmed/i);
    ok(await row('changed').evaluate(el => el.scrollWidth <= el.clientWidth + 1), 'summary fits the narrow report dock');
    // Compact mode keeps its existing panes. Switching away and back must not drop the selected evidence.
    const panes = page.getByRole('navigation', { name: 'Workspace panes' });
    const ask = page.getByRole('button', { name: 'Ask about this change', exact: true });
    await ask.waitFor();
    strictEqual(await ask.locator('span').isVisible(), false, 'at phone widths the named Ask control is icon-only');
    await ask.click();
    await page.getByRole('textbox', { name: 'Ask about PR #7', exact: true }).waitFor();
    await panes.getByRole('button', { name: 'Explorer', exact: true }).click();
    await page.getByRole('tab', { name: 'Merged PRs', selected: true }).waitFor();
    await dock.waitFor({ state: 'hidden' });
    await panes.getByRole('button', { name: 'Chat', exact: true }).click();
    await page.getByRole('textbox', { name: 'Ask about PR #7', exact: true }).waitFor();
    await panes.getByRole('button', { name: 'Map', exact: true }).click();
    await page.getByRole('region', { name: 'Map', exact: true }).waitFor();
    await dock.getByRole('tab', { name: 'Impact', selected: true }).waitFor();
    await file.getByRole('link', { name: 'Open source on GitHub' }).waitFor();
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
    strictEqual(new URL(page.url()).pathname, '/r/acme/app/pull/7/diff');
    deepStrictEqual(errors, []);
  });

  await ctx.test('an interrupted summary read recovers without discarding the report or regenerating', async (sub) => {
    const { repositoryId } = store.enqueueImport({ owner: 'acme', name: 'app', defaultBranch: 'main' }, 0);
    store.enqueueIndex(repositoryId, 7, 0);
    await createIndexWorker({ store, gitRoot: repo.root }).drain();
    const page = await browser.newPage({ viewport: { width: 1366, height: 768 } });
    sub.after(() => page.close());

    // Run both paths through the actual PR form and report tabs; only the view responses vary.
    let reads = 0;
    let failures = 1;
    const summaryWrites: string[] = [];
    page.on('request', (request) => {
      if (request.method() === 'POST' && new URL(request.url()).pathname.includes('summary')) summaryWrites.push(request.url());
    });
    await page.route('**/merges/7/view', async (route) => {
      reads++;
      if (reads > 1 && reads <= failures + 1) {
        await route.fulfill({ status: 503, body: 'Temporarily unavailable' });
        return;
      }
      const response = await route.fetch();
      const body = await response.json();
      const summary = reads === 1 ? { state: 'pending' } : {
        state: 'ready', model: 'fixture', cached: true, generatedAt: '2026-01-01T00:00:00Z',
        summary: { summary: 'The selected change is ready.', facts: [], risk: { level: 'low', reasons: [] }, downstream: [] },
      };
      await route.fulfill({ json: { ...body, summary } });
    });
    await page.goto(origin);
    await submit(page, `${ownerUrl}/pull/7`);
    await page.getByRole('tab', { name: 'Overview' }).click();
    const heading = page.locator('.overview-title');
    const written = page.getByText('The selected change is ready.', { exact: true });
    await written.waitFor({ timeout: 15_000 });
    strictEqual(reads, 3);
    strictEqual(await page.getByRole('button', { name: 'Retry loading' }).count(), 0);

    // Three consecutive failed GETs stop polling. The last good report stays usable.
    reads = 0;
    failures = 3;
    await page.reload();
    const retry = page.getByRole('button', { name: 'Retry loading' });
    await retry.waitFor({ timeout: 15_000 });
    strictEqual(await heading.isVisible(), true);
    strictEqual(await page.locator('.summary-slot').count(), 0, 'do not show a writing spinner when polling is paused');
    strictEqual(reads, 4);
    await retry.click();
    await written.waitFor();
    strictEqual(reads, 5);
    deepStrictEqual(summaryWrites, []);
  });

  await ctx.test('an unsupported-only change is not presented as a checked zero', async (sub) => {
    const page = await browser.newPage({ viewport: { width: 375, height: 812 } });
    sub.after(() => page.close());
    await page.goto(origin);
    await submit(page, `${ownerUrl}/pull/17`);
    const dock = page.getByRole('region', { name: 'Report dock' });
    const result = dock.locator('[data-report-row=affected]');
    await result.waitFor();
    await verifySummaryWidths(page, dock.getByRole('region', { name: 'Impact summary' }), async () => {
      match(await result.innerText(), /No dependency search was performed/i);
      strictEqual(await result.locator('[data-count]').count(), 0, 'an unchecked change cannot report numeric results');
      match(await dock.locator('[data-report-row=unassessed]').innerText(), /language|unsupported|not support/i);
      await dock.getByText('Runtime behavior not tested.', { exact: true }).waitFor();
    });
  });

  await ctx.test('report distinguishes submitted revisions from the landed range', async (sub) => {
    const page = await browser.newPage();
    sub.after(() => page.close());
    await page.goto(origin);
    await submit(page, `${ownerUrl}/pull/17`);
    const dock = page.getByRole('region', { name: 'Report dock' });
    await dock.getByText('Submitted patch only.', { exact: true }).waitFor();
    for (const tab of ['Overview', 'Diff']) {
      await dock.getByRole('tab', { name: tab, exact: true }).click();
      await dock.getByText('Compared revisions', { exact: true }).click();
      const comparison = dock.locator('.comparison');
      deepStrictEqual(await comparison.locator('dt').allTextContents(), ['Submitted base', 'Submitted head']);
      deepStrictEqual(await comparison.locator('dd').allTextContents(), repo.commits.slice(1, 3).map(sha => sha.slice(0, 7)));
      await dock.getByText(/exact landed changes could not be established/).waitFor();
      if (tab === 'Overview') match(await dock.locator('.overview-summary').innerText(), /^The submitted patch changed/);
    }
    await page.getByRole('tab', { name: 'Explorer' }).click();
    await page.getByRole('list', { name: 'Submitted files in PR #17' }).waitFor();
  });

  await ctx.test('a traced but unused symbol has a scoped zero', async (sub) => {
    const page = await browser.newPage({ viewport: { width: 375, height: 812 } });
    sub.after(() => page.close());
    await page.goto(origin);
    await submit(page, `${ownerUrl}/pull/18`);
    const result = page.getByRole('region', { name: 'Report dock' }).locator('[data-report-row=affected]');
    await result.waitFor();
    await verifySummaryWidths(page, page.getByRole('region', { name: 'Impact summary' }), async () => {
      match(await result.innerText(), /No dependents found in the code checked/i);
      await page.getByText('Runtime behavior not tested.', { exact: true }).waitFor();
    });
  });

  await ctx.test('an unmerged pull request returns a clear explanation instead of a workspace', async (sub) => {
    const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
    sub.after(() => page.close());
    await page.goto(origin);
    await submit(page, `${ownerUrl}/pull/8`);
    const error = page.getByRole('alert');
    await error.waitFor();
    match(await error.innerText(), /not (?:been )?merged|unmerged|only merged|hasn.t (?:been )?merged/i);
    strictEqual(page.url(), `${origin}/`);
    strictEqual(await page.getByRole('region', { name: 'Report dock' }).count(), 0);
  });

  await ctx.test('chat keeps the requested PR scope while opening and clears file focus for repository questions', async (sub) => {
    const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
    sub.after(() => page.close());
    let release!: () => void;
    const holdRecord = new Promise<void>(resolve => { release = resolve; });
    await page.route('**/merges/7', async route => {
      await holdRecord;
      await route.continue();
    });
    const questions: Record<string, unknown>[] = [];
    page.on('request', request => {
      if (new URL(request.url()).pathname === '/api/chat') questions.push(request.postDataJSON());
    });
    try {
      await page.goto(origin);
      await submit(page, `${ownerUrl}/pull/7`);
      const scope = page.getByRole('combobox', { name: 'Chat scope' });
      const draft = page.getByRole('textbox', { name: 'Ask about PR #7', exact: true });
      await draft.fill('hi');
      strictEqual(await scope.inputValue(), 'merge');
      ok(await page.getByRole('button', { name: 'Ask', exact: true }).isDisabled());
      await draft.press('Enter');
      strictEqual(questions.length, 0);
      release();

      // Choosing a changed file narrows a PR question, but not an explicit repository question.
      const dock = page.getByRole('region', { name: 'Report dock' });
      await dock.getByRole('tab', { name: 'Diff' }).click();
      await dock.getByRole('button', { name: /validate\.ts/ }).first().click();
      await page.locator('.chat-scope').getByText(/Focus: validate\.ts/).waitFor();
      strictEqual(await draft.inputValue(), 'hi');
      await draft.press('Enter');
      await page.locator('.chat-answer[data-status="done"]').waitFor();
      strictEqual(questions[0]?.merge, 7);
      strictEqual(questions[0]?.path, 'validate.ts');
      await scope.selectOption('repository');
      strictEqual(await page.locator('.chat-scope').getByText(/Focus:/).count(), 0);
      strictEqual(await page.locator('.chat-answer').count(), 0);
      const repoDraft = page.getByRole('textbox', { name: 'Ask about this repository', exact: true });
      await repoDraft.fill('hello');
      await repoDraft.press('Enter');
      await page.locator('.chat-answer[data-status="done"]').waitFor();
      strictEqual(questions.length, 2);
      ok(!('merge' in questions[1]!) && !('path' in questions[1]!));
      await scope.selectOption('merge');
      await page.getByText('hi', { exact: true }).first().waitFor();
      strictEqual(questions.length, 2, 'changing scope never asks a question');
    } finally {
      release();
    }
  });

  await ctx.test('repository entry starts in Explorer and choosing a sidebar PR opens Overview below the map', async (sub) => {
    const page = await browser.newPage();
    sub.after(() => page.close());
    await page.goto(origin);
    const banner = page.getByRole('banner');
    const brand = banner.locator('.entry-brand');
    const github = banner.getByRole('link', { name: 'Star Repo Master on GitHub' });
    const theme = banner.getByRole('button', { name: /theme/ });
    await brand.waitFor();
    await page.evaluate(() => document.fonts.ready);
    const headerGeometry = () => Promise.all([banner, brand, theme, github].map(el => el.boundingBox()));
    const entryHeader = await headerGeometry();
    strictEqual(await banner.getByRole('combobox').count(), 0);
    await submit(page, ownerUrl);
    const explorer = page.getByRole('tab', { name: 'Explorer', selected: true });
    await explorer.waitFor();
    strictEqual(page.url(), `${origin}/r/acme/app`);
    deepStrictEqual(await headerGeometry(), entryHeader, 'changing screens must not move the brand or global actions');
    strictEqual(await github.getAttribute('href'), 'https://github.com/AnsariTazeem/repo-master');
    const picker = banner.getByRole('combobox', { name: 'Repository' });
    strictEqual(await picker.inputValue(), 'acme/app');
    const pickerBox = await picker.boundingBox();
    ok(pickerBox && Math.abs(pickerBox.x + pickerBox.width / 2 - page.viewportSize()!.width / 2) <= 1);
    strictEqual(await banner.getByRole('button', { name: /pane/ }).count(), 0);
    const navToggle = page.getByRole('button', { name: 'Expand navigation pane' });
    await explorer.focus();
    await page.keyboard.press('[');
    await navToggle.waitFor();
    ok(await navToggle.evaluate(el => el === document.activeElement));
    await navToggle.press('Enter');
    await explorer.waitFor();
    const dock = page.getByRole('region', { name: 'Report dock' });
    strictEqual(await dock.count(), 0);
    await page.getByRole('tab', { name: 'Merged PRs' }).click();
    await page.getByRole('list', { name: 'Merged PRs' }).getByRole('button', { name: /#7\b/ }).click();
    await dock.getByRole('tab', { name: 'Overview', selected: true }).waitFor();
    strictEqual(page.url(), `${origin}/r/acme/app/pull/7`);
    const map = page.getByRole('region', { name: 'Map', exact: true });
    await map.waitFor();
    const box = await dock.boundingBox();
    const mapBox = await map.boundingBox();
    ok(box && mapBox && box.y - mapBox.y >= 96, 'the map has visible room above the report');
    const initialDock = Math.min(320, Math.max(168, page.viewportSize()!.height * 35 / 100));
    strictEqual(box.height, initialDock, 'the initial desktop dock leaves room for the map');
    const resize = dock.getByRole('separator', { name: 'Resize report' });
    await resize.focus();
    await page.keyboard.press('ArrowUp');
    strictEqual((await dock.boundingBox())?.height, initialDock + 24, 'keyboard resizing adds 24px to the visible height');
    const handle = await resize.boundingBox();
    ok(handle);
    const x = handle.x + handle.width / 2, y = handle.y + handle.height / 2;
    await page.mouse.move(x, y);
    await page.mouse.down();
    await page.mouse.move(x, y + 60, { steps: 3 });
    await page.mouse.up();
    ok(((await dock.boundingBox())?.height ?? Infinity) < initialDock, 'dragging down shrinks the dock below its initial height');
    await dock.getByRole('tab', { name: 'Impact' }).click();
    strictEqual(page.url(), `${origin}/r/acme/app/pull/7/impact`);
    await dock.getByRole('tab', { name: 'Diff' }).click();
    strictEqual(page.url(), `${origin}/r/acme/app/pull/7/diff`);
    await dock.getByRole('button', { name: 'validate.ts', exact: true }).click();
    const target = `${origin}/r/acme/app/pull/7/diff?file=validate.ts`;
    await page.waitForURL(target);
    await page.reload();
    await dock.getByRole('tab', { name: 'Diff', selected: true }).waitFor();
    await dock.getByText('return name.length > 0;', { exact: false }).first().waitFor();
    await page.goBack();
    await page.waitForURL(`${origin}/r/acme/app/pull/7/diff`);
    await page.goBack();
    await dock.getByRole('tab', { name: 'Impact', selected: true }).waitFor();
    await page.goForward();
    await page.goForward();
    await page.waitForURL(target);
    await map.waitFor();
    await dock.getByRole('button', { name: 'Close report' }).click();
    await dock.waitFor({ state: 'hidden' });
    await page.getByRole('button', { name: 'Show report' }).click();
    await dock.getByRole('tab', { name: 'Diff', selected: true }).waitFor();
    strictEqual(new URL(page.url()).pathname, '/r/acme/app/pull/7/diff');
  });

  await ctx.test('a new visitor explicitly opens a shared file without losing its exact PR or path', async (sub) => {
    // A new browser context has no membership, even though another visitor has already opened this repository.
    const page = await browser.newPage();
    sub.after(() => page.close());
    const writes: string[] = [];
    page.on('request', request => {
      if (request.method() === 'POST') writes.push(new URL(request.url()).pathname);
    });
    const file = 'src/measure + 50%.ts';
    const query = new URLSearchParams({ file });
    const target = `${origin}/r/acme/app/pull/19/diff?${query}`;
    const list = page.waitForResponse(r => new URL(r.url()).pathname === '/api/repositories');
    await page.goto(target);
    deepStrictEqual((await (await list).json()).repositories, []);
    const open = page.getByRole('button', { name: 'Open PR #19', exact: true });
    await open.waitFor();
    strictEqual(await page.getByLabel(/Public GitHub URL/).inputValue(), `${ownerUrl}/pull/19`);
    strictEqual(page.url(), target);
    deepStrictEqual(writes, []);
    await open.click();
    const dock = page.getByRole('region', { name: 'Report dock' });
    await dock.getByRole('tab', { name: 'Diff', selected: true }).waitFor();
    await dock.getByText('export const percent = 50;', { exact: false }).first().waitFor();
    strictEqual(page.url(), target);
    deepStrictEqual(writes, ['/api/repositories']);

    const previous = new URLSearchParams({ repository: 'acme/app', merge: '19', report: 'diff', path: file });
    await page.goto(`${origin}/?${previous}`);
    await page.waitForURL(target);
    await dock.getByRole('tab', { name: 'Diff', selected: true }).waitFor();
    await dock.getByText('export const percent = 50;', { exact: false }).first().waitFor();
    deepStrictEqual(writes, ['/api/repositories'], 'a legacy bookmark never reimports or regenerates');

    // Case variations in copied GitHub names must match this visitor's existing membership.
    await page.goto(`${origin}/r/ACME/App/pull/19/diff?${query}`);
    await dock.getByText('export const percent = 50;', { exact: false }).first().waitFor();
    deepStrictEqual(writes, ['/api/repositories']);

    // Simulate a comparison not yet in this workspace; after an explicit import the exact read succeeds.
    const ownedWrites = writes.length;
    const recordRoute = '**/api/repositories/acme/app/merges/19';
    await page.route(recordRoute, route => writes.length === ownedWrites
      ? route.fulfill({ status: 404, json: { error: 'not found' } })
      : route.continue());
    await page.goto(target);
    const openRecord = dock.getByRole('button', { name: 'Open PR #19', exact: true });
    await openRecord.waitFor();
    strictEqual(writes.length, ownedWrites);
    await openRecord.click();
    await dock.getByText('export const percent = 50;', { exact: false }).first().waitFor();
    strictEqual(page.url(), target);
    deepStrictEqual(writes, ['/api/repositories', '/api/repositories']);
    await page.unroute(recordRoute);

    // Owning the repository is not permission to fetch a missing PR just by visiting a link.
    await page.goto(`${origin}/r/acme/app/pull/8/impact`);
    const missing = dock.getByRole('button', { name: 'Open PR #8', exact: true });
    await missing.waitFor();
    deepStrictEqual(writes, ['/api/repositories', '/api/repositories']);
    await missing.click();
    await dock.getByRole('alert').waitFor();
    match(await dock.getByRole('alert').innerText(), /not.*merged|only merged/i);
    strictEqual(writes.length, 3);
  });

  await ctx.test('workspace leaves room for the map, keeps chat in view, and previews rows without navigating', async (sub) => {
    const page = await browser.newPage({ viewport: { width: 1366, height: 768 }, colorScheme: 'light', reducedMotion: 'reduce' });
    sub.after(() => page.close());
    await page.goto(origin);
    await submit(page, ownerUrl);
    await page.waitForURL(`${origin}/r/acme/app`);
    const navigation = page.getByRole('complementary', { name: 'Repository navigation' });
    await navigation.getByRole('tab', { name: 'Merged PRs' }).click();

    // Preview by pointer and keyboard. Only explicit activation may change the URL or open a report.
    for (const [number, event] of [[17, 'hover'], [7, 'focus']] as const) {
      const row = navigation.getByRole('button', { name: new RegExp(`#${number}\\b`) });
      const loaded = page.waitForResponse(response => new URL(response.url()).pathname.endsWith(`/merges/${number}/view`) && response.ok());
      await row[event]();
      await loaded;
      strictEqual(page.url(), `${origin}/r/acme/app`);
      strictEqual(await page.getByRole('region', { name: 'Report dock' }).count(), 0);
    }
    await page.keyboard.press('Enter');
    const dock = page.getByRole('region', { name: 'Report dock' });
    await dock.getByRole('tab', { name: 'Overview', selected: true }).waitFor();
    const url = page.url();
    strictEqual(url, `${origin}/r/acme/app/pull/7`);
    const map = page.getByRole('region', { name: 'Map', exact: true });
    const splitter = page.getByRole('separator', { name: 'Resize report' });
    const composer = page.getByRole('textbox', { name: 'Ask about PR #7' });

    // The panel owns its toggle: only its reopener remains when collapsed.
    // Changing presentation must not reset the pending question or navigate.
    const closeChat = page.locator('#right-pane').getByRole('button', { name: 'Collapse chat pane' });
    const reopenChat = page.locator('.map-bar').getByRole('button', { name: 'Expand chat pane' });
    await composer.fill('Keep this question');
    await closeChat.press('Enter');
    await page.waitForFunction(() => document.activeElement?.id === 'expand-chat-pane');
    strictEqual(await closeChat.isVisible(), false);
    await reopenChat.press('Enter');
    await page.waitForFunction(() => document.activeElement?.id === 'collapse-chat-pane');
    strictEqual(await reopenChat.isVisible(), false);
    strictEqual(await composer.inputValue(), 'Keep this question');
    strictEqual(page.url(), url);
    await composer.fill('');
    const send = page.getByRole('button', { name: 'Ask', exact: true });
    const height = Math.round((await dock.boundingBox())!.height);
    await waitForReportHeight(page, height);
    await splitter.press('ArrowUp');
    await waitForReportHeight(page, height + 24);
    await splitter.press('ArrowDown');
    await waitForReportHeight(page, height);

    for (const width of [1366, 1100]) {
      await page.setViewportSize({ width, height: 768 });
      const [canvas, report, input, button] = await Promise.all([map, dock, composer, send].map(el => el.boundingBox()));
      ok(canvas && report && input && button, 'map, report and chat controls are all visible on desktop');
      ok(canvas.width > width * 0.45, `map retains usable width at ${width}px`);
      ok(report.y - canvas.y >= 160 && report.y + report.height <= 769, 'report sits below the visible map and above the fold');
      ok(input.y + input.height <= 769 && button.y + button.height <= 769, 'chat composer fits without scrolling');
    }
    await page.getByRole('button', { name: 'Switch to dark theme' }).click();
    await page.setViewportSize({ width: 320, height: 568 });
    const panes = page.getByRole('navigation', { name: 'Workspace panes' });
    const chatPane = panes.getByRole('button', { name: 'Chat', exact: true });
    await chatPane.click();
    await composer.waitFor();
    const [input, button, switcher] = await Promise.all([composer, send, panes].map(el => el.boundingBox()));
    ok(input && button && switcher, 'phone composer and pane navigation are visible');
    ok(input.y + input.height <= switcher.y + 1 && button.y + button.height <= switcher.y + 1,
      'compact pane navigation does not cover the chat composer');
    ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), 'no horizontal page scroll');
    await panes.getByRole('button', { name: 'Map', exact: true }).click();
    await dock.getByRole('tab', { name: 'Overview', selected: true }).waitFor();
    strictEqual(page.url(), url, 'resize, keyboard splitter, theme and compact-pane changes leave the chosen PR address alone');
    await page.reload();
    await dock.getByRole('tab', { name: 'Overview', selected: true }).waitFor();
    strictEqual(page.url(), url);

    // On a short phone the default split leaves room to use the map; resizing
    // starts at the actual report height rather than jumping to desktop's 320px.
    const [compactMap, compactDock] = await Promise.all([map, dock].map(el => el.boundingBox()));
    ok(compactMap && compactDock && compactMap.height >= 170);
    ok(compactMap.y + compactMap.height <= compactDock.y + 1, 'the report never covers the bottom of the compact map');
    ok(compactDock.height >= 120 && compactDock.height < 320);
    const initial = Math.round(compactDock.height);
    await waitForReportHeight(page, initial);
    await splitter.press('ArrowUp');
    await waitForReportHeight(page, initial + 24);
    strictEqual(Math.round((await dock.boundingBox())!.height), initial + 24);
  });

  await ctx.test('editing a shared target opens the typed PR, and malformed links never import', async (sub) => {
    const page = await browser.newPage();
    sub.after(() => page.close());
    const writes: number[] = [];
    page.on('request', request => {
      if (request.method() === 'POST' && new URL(request.url()).pathname === '/api/repositories') {
        writes.push(request.postDataJSON().pullNumber);
      }
    });
    await page.goto(`${origin}/?repository=acme%2Fapp&merge=garbage`);
    await page.getByText('Workspace link not found', { exact: true }).waitFor();
    const notFound = await page.goto(`${origin}/r/acme/app/pull/0/impact`);
    strictEqual(notFound?.status(), 404);
    deepStrictEqual(writes, []);

    await page.goto(`${origin}/r/acme/app/pull/19/diff?file=unselected.ts`);
    await page.getByRole('button', { name: 'Open PR #19' }).waitFor();
    await submit(page, `${ownerUrl}/pull/7`);
    await page.getByRole('tab', { name: 'Impact', selected: true }).waitFor();
    strictEqual(page.url(), `${origin}/r/acme/app/pull/7/impact`);
    deepStrictEqual(writes, [7], 'the original shared PR was never submitted');
  });
});
