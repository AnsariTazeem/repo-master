import { deepStrictEqual, match, ok, strictEqual } from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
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
import { newVisitorId, visitorCookieName } from '../src/server/visitors/index.ts';
import type { OverviewReport } from '../src/server/analysis/overview/report.ts';
import type { ImpactReport } from '../src/server/analysis/impact/report.ts';
import type { MergeInventory } from '../src/server/merges/inventory.ts';
import type { FilePatchResponse } from '../src/client/api.ts';
import type { FilePatch } from '../src/server/merges/file-patch.ts';
import type { PackageMap } from '../src/server/packages/map.ts';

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

test('Explorer retries root and nested pages while retaining loaded entries', async (t) => {
  const fixture = createMergeRepo(t, {
    'README.md': 'original',
    'src/change.ts': 'export const value = 1;',
    'src/second.ts': 'export const stable = 3;',
  }, { 'src/change.ts': 'export const value = 2;' });
  const store = openStore(':memory:', [fixture.repository([[7, 0, 1]])]);
  const github = createGithubClient({ token: '', fetch: mockGithubFetch({
    '/repos/acme/app': { name: 'app', private: false, default_branch: 'main', owner: { login: 'acme' } },
  }).fetch });
  const imports = createImportService({ store, github, importer: { kick() {} }, gitRoot: fixture.root });
  const server = createApp({ store, github, imports, gitRoot: fixture.root, clientRoot: client.directory,
    graph: store.graph, visitors: store, backgroundIndexing: true });
  await server.listen({ host: '127.0.0.1', port: 0 });
  t.after(async () => { await server.close(); store.close(); });
  const url = 'http://127.0.0.1:' + (server.server.address() as AddressInfo).port;
  const context = await browser.newContext({ viewport: { width: 1200, height: 768 }, reducedMotion: 'reduce' });
  const page = await context.newPage();
  page.setDefaultTimeout(30_000);
  const reads = new Map<string, number>();
  const firstPaths = new Map<string, string>();
  const lastPaths = new Map<string, string>();
  const key = (directory: string, offset: number) => JSON.stringify([directory, offset]);
  try {
    const added = await context.request.post(url + '/api/repositories', { data: { url: 'https://github.com/acme/app' } });
    strictEqual(added.ok(), true);
    // Keep the independent repository map on its package view. Its small-tree
    // sampler would otherwise request the same root and folder URLs as Explorer.
    await page.route('**/api/repositories/acme/app/map?**', (route) => route.fulfill({
      json: {
        repository: 'acme/app',
        revision: new URL(route.request().url()).searchParams.get('revision'),
        totalFiles: 20_221,
        totalPackages: 1,
        edges: [],
        nodes: [{ id: 'src', label: 'Src', kind: 'package', fileCount: 20_221 }],
      },
    }));
    await page.route('**/api/repositories/acme/app/tree?**', async (route) => {
      const params = new URL(route.request().url()).searchParams;
      const directory = params.get('path') ?? '';
      const offset = Number(params.get('offset') ?? '0');
      if ((directory !== '' && directory !== 'src') || (offset !== 0 && offset !== 1)) return route.continue();
      const pageKey = key(directory, offset);
      const count = (reads.get(pageKey) ?? 0) + 1;
      reads.set(pageKey, count);
      if (count === 1) return route.fulfill({ status: 503, json: { error: 'Temporarily unavailable' } });
      if (offset !== 0) return route.continue();
      const response = await route.fetch();
      strictEqual(response.ok(), true);
      const level = await response.json();
      strictEqual(level.entries.length, 2, 'two real fixture entries in the folder');
      firstPaths.set(directory, level.entries[0].path);
      lastPaths.set(directory, level.entries[1].path);
      return route.fulfill({ response, json: { ...level, entries: level.entries.slice(0, 1), omitted: 1, nextOffset: 1 } });
    });
    await page.goto(url + '/r/acme/app');
    await page.locator('.package-map').waitFor();
    await page.evaluate(() => document.fonts.ready);
    const explorer = page.getByRole('complementary', { name: 'Repository navigation' });
    const tree = explorer.locator('.explorer-viewport');
    ok(await explorer.evaluate((el) => Math.abs(el.getBoundingClientRect().width - 240) <= 1), 'the sidebar is at its minimum desktop width');
    const countFits = (el: Element) => {
      const row = el.closest('.explorer-load-state');
      const button = row?.querySelector('button');
      if (!row || !button) return false;
      const bounds = el.getBoundingClientRect();
      const rowBounds = row.getBoundingClientRect();
      return bounds.width > 0 && el.scrollWidth <= el.clientWidth + 1 &&
        bounds.left >= button.getBoundingClientRect().right - 1 && bounds.right <= rowBounds.right + 1 &&
        row.scrollWidth <= row.clientWidth + 1;
    };
    const entry = (path: string) => tree.locator('[data-path=' + JSON.stringify(path) + ']');
    for (const directory of ['', 'src']) {
      if (directory) await tree.getByRole('button', { name: 'src', exact: true }).click();
      const label = directory || 'repository files';
      const retryFirst = tree.getByRole('button', { name: 'Retry reading ' + label, exact: true });
      await retryFirst.waitFor();
      strictEqual(await retryFirst.locator('..').locator('.explorer-remaining').count(), 0);
      strictEqual(await retryFirst.getAttribute('aria-describedby'), null);
      strictEqual(reads.get(key(directory, 0)), 1);
      if (directory) await entry('README.md').waitFor();
      await retryFirst.press('Enter');
      const more = tree.getByRole('button', { name: 'Show more entries in ' + label, exact: true });
      await more.waitFor();
      const remaining = more.locator('..').locator('.explorer-remaining');
      await remaining.waitFor();
      strictEqual(await remaining.textContent(), '1 more');
      strictEqual(await remaining.getAttribute('aria-hidden'), 'true');
      ok(await remaining.evaluate(countFits), 'remaining count fits the narrow folder row');
      const remainingId = await more.locator('..').getByText('1 entry remaining', { exact: true }).getAttribute('id');
      ok(remainingId);
      strictEqual(await more.getAttribute('aria-describedby'), remainingId);
      const first = firstPaths.get(directory);
      const last = lastPaths.get(directory);
      ok(first && last);
      await entry(first).waitFor();
      strictEqual(await entry(last).count(), 0);
      strictEqual(reads.get(key(directory, 0)), 2, 'one deliberate first-page retry in ' + label);
      await more.press('Enter');
      const retryMore = tree.getByRole('button', { name: 'Retry loading more entries in ' + label, exact: true });
      await retryMore.waitFor();
      const retryRemaining = retryMore.locator('..').locator('.explorer-remaining');
      await retryRemaining.waitFor();
      strictEqual(await retryRemaining.textContent(), '1 more');
      ok(await retryRemaining.evaluate(countFits), 'remaining count fits the narrow retry row');
      strictEqual(await retryMore.locator('..').getByText('1 entry remaining', { exact: true }).getAttribute('id'), remainingId);
      strictEqual(await retryMore.getAttribute('aria-describedby'), remainingId);
      strictEqual(reads.get(key(directory, 1)), 1);
      await entry(first).waitFor();
      if (directory) await entry('README.md').waitFor();
      await retryMore.press('Enter');
      await entry(last).waitFor();
      await retryMore.waitFor({ state: 'hidden' });
      strictEqual(await tree.locator('.explorer-remaining').count(), 0);
      strictEqual(await tree.getByText('1 entry remaining', { exact: true }).count(), 0);
      strictEqual(await entry(first).count(), 1);
      strictEqual(await entry(last).count(), 1, 'no duplicate entries after retry');
      strictEqual(reads.get(key(directory, 1)), 2, 'one deliberate retry of the same offset in ' + label);
    }
    strictEqual(reads.size, 4);
  } finally {
    await context.close();
  }
});

test('Explorer opens unchanged files at the displayed revision without changing the selected report', async (t) => {
  const fixture = createMergeRepo(t, {
    'README.md': 'original',
    'src/change.ts': 'export const value = 1;',
    'src/space #.ts': 'export const stable = 3;',
  }, { 'src/change.ts': 'export const value = 2;' }, { 'README.md': 'later' });
  const store = openStore(':memory:', [fixture.repository([[7, 0, 1], [8, 1, 2]])]);
  const github = createGithubClient({ token: '', fetch: mockGithubFetch({
    '/repos/acme/app': { name: 'app', private: false, default_branch: 'main', owner: { login: 'acme' } },
  }).fetch });
  const imports = createImportService({ store, github, importer: { kick() {} }, gitRoot: fixture.root });
  const server = createApp({ store, github, imports, gitRoot: fixture.root, clientRoot: client.directory,
    graph: store.graph, visitors: store, backgroundIndexing: true });
  await server.listen({ host: '127.0.0.1', port: 0 });
  t.after(async () => { await server.close(); store.close(); });
  const url = 'http://127.0.0.1:' + (server.server.address() as AddressInfo).port;
  const context = await browser.newContext({ viewport: { width: 1366, height: 768 } });
  await context.addInitScript(() => {
    const opened: { url: string; target?: string; features?: string }[] = [];
    Object.defineProperty(window, '__sourceOpenCalls', { value: opened });
    Object.defineProperty(window, 'open', {
      configurable: true,
      value: (source?: string | URL, target?: string, features?: string) => {
        opened.push({ url: String(source), target, features });
        return null;
      },
    });
  });
  const page = await context.newPage();
  page.setDefaultTimeout(30_000);
  const opened = () => page.evaluate(() => Reflect.get(window, '__sourceOpenCalls') as
    { url: string; target?: string; features?: string }[]);
  const sourceLink = (pin: string) => 'https://github.com/acme/app/blob/' + pin + '/src/space%20%23.ts';
  try {
    const added = await context.request.post(url + '/api/repositories', { data: { url: 'https://github.com/acme/app' } });
    strictEqual(added.ok(), true);
    await page.goto(url + '/r/acme/app');
    const explorer = page.getByRole('complementary', { name: 'Repository navigation' });
    const tree = explorer.locator('.explorer-viewport');
    const source = tree.getByRole('button', { name: 'Open source for src/space #.ts on GitHub (new tab)', exact: true });
    await tree.getByRole('button', { name: 'src', exact: true }).click();
    await source.waitFor();
    strictEqual((await opened()).length, 0, 'rendering a tree does not open external source');
    await source.click();
    deepStrictEqual(await opened(), [{ url: sourceLink(fixture.commits[2]), target: '_blank', features: 'noopener,noreferrer' }]);
    strictEqual(new URL(page.url()).pathname, '/r/acme/app');

    await page.goto(url + '/r/acme/app/pull/7');
    const report = page.getByRole('region', { name: 'Report dock' });
    await report.waitFor();
    await page.getByRole('tab', { name: 'Explorer', exact: true }).click();
    await explorer.getByRole('button', { name: 'All files', exact: true }).click();
    await tree.getByRole('button', { name: 'src M 1', exact: true }).click();
    await source.waitFor();
    const priorPath = new URL(page.url()).pathname;
    await source.press('Enter');
    deepStrictEqual(await opened(), [{ url: sourceLink(fixture.commits[1]), target: '_blank', features: 'noopener,noreferrer' }]);
    strictEqual(new URL(page.url()).pathname, priorPath, 'opening evidence does not change PR selection');
    await report.waitFor();
    const changed = tree.locator('button[data-path="src/change.ts"]');
    await changed.click();
    await report.getByRole('tab', { name: 'Diff', selected: true }).waitFor();
    await page.waitForURL(target => target.pathname.includes('/pull/7/diff') && target.searchParams.get('file') === 'src/change.ts');
    strictEqual((await opened()).length, 1, 'the changed row still uses local Diff rather than opening GitHub');
  } finally {
    await context.close();
  }
});


test('Chat Sources match rendered citation markers while retaining literal code and pinned source links', async (t) => {
  const alternatePath = 'src/' + 'alternate'.repeat(14) + '/value.ts';
  const fixture = createMergeRepo(t, {
    'src/indexed.ts': 'export const values = [1, 2];',
    'src/value.ts': 'export const value = 2;',
    [alternatePath]: 'export const first = 1;\nexport const second = 2;\nexport const value = first + second;',
  }, { 'src/value.ts': 'export const value = 3;', [alternatePath]: 'export const value = 4;' });
  const store = openStore(':memory:', [fixture.repository([[7, 0, 1]])]);
  const github = createGithubClient({ token: '', fetch: mockGithubFetch({
    '/repos/acme/app': { name: 'app', private: false, default_branch: 'main', owner: { login: 'acme' } },
  }).fetch });
  const imports = createImportService({ store, github, importer: { kick() {} }, gitRoot: fixture.root });
  const server = createApp({ store, github, imports, gitRoot: fixture.root, clientRoot: client.directory,
    graph: store.graph, visitors: store, backgroundIndexing: true });
  await server.listen({ host: '127.0.0.1', port: 0 });
  t.after(async () => { await server.close(); store.close(); });
  const url = 'http://127.0.0.1:' + (server.server.address() as AddressInfo).port;
  const context = await browser.newContext({ viewport: { width: 1366, height: 768 } });
  await context.addInitScript(() => {
    const opened: { url: string; target?: string; features?: string }[] = [];
    Object.defineProperty(window, '__sourceOpenCalls', { value: opened });
    Object.defineProperty(window, 'open', {
      configurable: true,
      value: (source?: string | URL, target?: string, features?: string) => {
        opened.push({ url: String(source), target, features });
        return null;
      },
    });
  });
  const page = await context.newPage();
  page.setDefaultTimeout(30_000);
  const revision = fixture.commits[1];
  const shortRevision = revision.slice(0, 7);
  const olderRevision = fixture.commits[0];
  const olderShort = olderRevision.slice(0, 7);
  const citations = [
    { id: 1, path: 'src/indexed.ts', symbol: 'values', kind: 'file', startLine: 1, endLine: 1, revision, shortRevision },
    { id: 2, path: 'src/value.ts', symbol: 'value', kind: 'file', startLine: 1, endLine: 1, revision, shortRevision },
    { id: 3, path: alternatePath, symbol: 'value', kind: 'file', startLine: 1, endLine: 3, revision: olderRevision, shortRevision: olderShort },
  ];
  const answer = ['See [2] and [3].', '', 'Use `values[1]`.', '', '```ts', 'const x = values[1];', '```'].join('\n');
  const events = [
    { type: 'start' },
    { type: 'delta', text: answer },
    { type: 'citations', citations },
    { type: 'done', mode: 'model', unverified: [] },
  ];
  let requests = 0;
  try {
    const added = await context.request.post(url + '/api/repositories', { data: { url: 'https://github.com/acme/app' } });
    strictEqual(added.ok(), true);
    const listed = await context.request.get(url + '/api/repositories');
    strictEqual(listed.ok(), true);
    const collection = await listed.json() as { repositories: { id: string; accessScope?: string }[] };
    const repository = collection.repositories.find((entry) => entry.id === 'acme/app');
    ok(repository);
    await page.route(url + '/api/chat', async (route) => {
      requests += 1;
      strictEqual(route.request().method(), 'POST');
      const request = route.request().postDataJSON();
      strictEqual(request.repository, 'acme/app');
      strictEqual(request.merge, undefined);
      await route.fulfill({
        status: 200,
        headers: { 'content-type': 'text/event-stream', ...(repository.accessScope ? { 'x-repository-scope': repository.accessScope } : {}) },
        body: events.map((event) => 'data: ' + JSON.stringify(event) + '\n\n').join(''),
      });
    });
    await page.goto(url + '/r/acme/app');
    const chat = page.getByRole('complementary', { name: 'Chat', exact: true });
    await chat.getByRole('button', { name: 'How is this repository organized?', exact: true }).click();
    const complete = chat.locator('.chat-answer[data-status="done"]');
    await complete.waitFor();
    strictEqual(requests, 1);
    const sources = complete.getByRole('list', { name: 'Sources', exact: true });
    const primaryLabel = 'src/value.ts:1 @ ' + shortRevision;
    const alternateLabel = alternatePath + ':1-3 @ ' + olderShort;
    const chip = sources.getByRole('button', { name: primaryLabel + ': open in GitHub', exact: true });
    const alternate = sources.getByRole('button', { name: alternateLabel + ': open in GitHub', exact: true });
    await chip.waitFor();
    await alternate.waitFor();
    strictEqual(await sources.getByRole('button').count(), 2);
    const primaryName = chip.locator('.citation-name');
    const alternateName = alternate.locator('.citation-name');
    await primaryName.waitFor();
    await alternateName.waitFor();
    strictEqual(await primaryName.textContent(), primaryLabel);
    strictEqual(await alternateName.textContent(), alternateLabel);
    await page.evaluate(async () => { await document.fonts.ready; });
    const geometry = await alternateName.evaluate((el) => {
      const range = document.createRange();
      range.selectNodeContents(el);
      const box = el.getBoundingClientRect();
      const fragments = Array.from(range.getClientRects());
      const id = el.parentElement?.querySelector('.citation-id');
      const target = el.parentElement?.querySelector('.citation-target');
      return {
        wrapped: fragments.length > 1,
        contained: fragments.every((r) => r.left >= box.left - 1 && r.right <= box.right + 1 && r.top >= box.top - 1 && r.bottom <= box.bottom + 1),
        noOverflow: el.scrollWidth <= el.clientWidth + 1 && !!id && !!target &&
          box.left >= id.getBoundingClientRect().right - 1 && box.right <= target.getBoundingClientRect().left + 1,
      };
    });
    deepStrictEqual(geometry, { wrapped: true, contained: true, noOverflow: true });
    strictEqual(await complete.getByRole('button', { name: 'Open citation 1', exact: true }).count(), 0);
    const inline = complete.getByRole('button', { name: 'Open citation 2', exact: true });
    await inline.waitFor();
    const alternateInline = complete.getByRole('button', { name: 'Open citation 3', exact: true });
    await alternateInline.waitFor();
    strictEqual(await complete.locator('p code').textContent(), 'values[1]');
    strictEqual(await complete.locator('pre code').textContent(), 'const x = values[1];');
    const opened = () => page.evaluate(() => Reflect.get(window, '__sourceOpenCalls') as
      { url: string; target?: string; features?: string }[]);
    strictEqual((await opened()).length, 0);
    await chip.click();
    await inline.press('Enter');
    await alternate.press('Enter');
    await alternateInline.press('Enter');
    const expected = { url: 'https://github.com/acme/app/blob/' + revision + '/src/value.ts#L1', target: '_blank', features: 'noopener,noreferrer' };
    const olderExpected = { url: 'https://github.com/acme/app/blob/' + olderRevision + '/' + alternatePath + '#L1-L3', target: '_blank', features: 'noopener,noreferrer' };
    deepStrictEqual(await opened(), [expected, expected, olderExpected, olderExpected]);
    strictEqual(new URL(page.url()).pathname, '/r/acme/app');
  } finally {
    await context.close();
  }
});


test('Overview reveals changed symbols per file while preserving group limits', async (t) => {
  const functions = (prefix: string, version: number, count = 7) =>
    Array.from({ length: count }, (_, index) => 'export function ' + prefix + index + '() {\n  return ' + (version * 100 + index) + ';\n}\n').join('\n');
  const extras = (version: number) => Object.fromEntries(Array.from({ length: 7 }, (_, index) =>
    ['src/extra' + index + '.ts', functions('extra' + index + '_', version, 1)]));
  const fixture = createMergeRepo(t, {
    'src/a.ts': functions('alpha', 1),
    'src/b.ts': functions('beta', 1),
    ...extras(1),
  }, { 'src/a.ts': functions('alpha', 2), 'src/b.ts': functions('beta', 2) },
  { 'src/a.ts': functions('alpha', 3), 'src/b.ts': functions('beta', 3), ...extras(3) });
  const repository = { ...fixture.repository([[7, 0, 1], [8, 1, 2]]), status: 'ready', branch: 'main', headRevision: fixture.commits[2] };
  const store = openStore(':memory:', [repository]);
  const visitor = newVisitorId();
  store.add(visitor, 'acme', 'app');
  const server = createApp({ store, visitors: store, gitRoot: fixture.root, clientRoot: client.directory, graph: store.graph });
  await server.listen({ host: '127.0.0.1', port: 0 });
  t.after(async () => { await server.close(); store.close(); });
  const url = 'http://127.0.0.1:' + (server.server.address() as AddressInfo).port;
  const context = await browser.newContext({ viewport: { width: 1366, height: 768 }, reducedMotion: 'reduce' });
  await context.addCookies([{ name: visitorCookieName, value: visitor, url }]);
  const page = await context.newPage();
  page.setDefaultTimeout(30_000);
  const readReport = async (number: number, count: number, before: string, landed: string) => {
    const response = await context.request.get(url + '/api/repositories/acme/app/merges/' + number + '/overview');
    strictEqual(response.ok(), true);
    const overview = await response.json() as OverviewReport;
    strictEqual(overview.state, 'available');
    strictEqual(overview.merge, number);
    deepStrictEqual(overview.comparison, { before, landed });
    strictEqual(overview.groups.find((group) => group.id === 'source')?.count, count);
    for (const [path, prefix] of [['src/a.ts', 'alpha'], ['src/b.ts', 'beta']]) {
      const symbols = overview.symbols.find((entry) => entry.path === path)?.symbols;
      ok(symbols);
      deepStrictEqual(symbols.map((symbol) => symbol.name).sort(), Array.from({ length: 7 }, (_, index) => prefix + index));
    }
    return overview;
  };
  const names = (overview: OverviewReport, path: string) => overview.symbols.find((entry) => entry.path === path)!.symbols.map((symbol) => symbol.name);
  try {
    const seven = await readReport(7, 2, fixture.commits[0], fixture.commits[1]);
    const eight = await readReport(8, 9, fixture.commits[1], fixture.commits[2]);
    await page.goto(url + '/r/acme/app/pull/7');
    const dock = page.getByRole('region', { name: 'Report dock' });
    const report = dock.getByRole('tabpanel', { name: 'Overview', exact: true });
    const source = report.locator('[data-group="source"]');
    const groupToggle = source.locator('.overview-toggle');
    const symbols = (path: string) => source.getByRole('list', { name: 'Changed symbols in ' + path, exact: true }).locator('li > code');
    const a = symbols('src/a.ts');
    const b = symbols('src/b.ts');
    const more = source.getByRole('button', { name: 'Show 1 more symbol in src/a.ts', exact: true });
    const fewer = source.getByRole('button', { name: 'Show fewer symbols in src/a.ts', exact: true });
    await a.first().waitFor();
    deepStrictEqual(await a.allTextContents(), names(seven, 'src/a.ts').slice(0, 6));
    deepStrictEqual(await b.allTextContents(), names(seven, 'src/b.ts').slice(0, 6));
    strictEqual(await source.getByRole('button', { name: /^Show \d+ more files?$/ }).count(), 0);
    strictEqual(await more.getAttribute('aria-expanded'), 'false');
    await more.press('Enter');
    await fewer.waitFor();
    strictEqual(await fewer.getAttribute('aria-expanded'), 'true');
    strictEqual(await fewer.evaluate((button) => button === document.activeElement), true);
    deepStrictEqual(await a.allTextContents(), names(seven, 'src/a.ts'));
    deepStrictEqual(await b.allTextContents(), names(seven, 'src/b.ts').slice(0, 6));
    strictEqual(new URL(page.url()).pathname, '/r/acme/app/pull/7');
    await fewer.press('Space');
    await more.waitFor();
    strictEqual(await more.evaluate((button) => button === document.activeElement), true);
    deepStrictEqual(await a.allTextContents(), names(seven, 'src/a.ts').slice(0, 6));
    await more.press('Enter');
    await fewer.waitFor();
    await groupToggle.click();
    await a.first().waitFor({ state: 'hidden' });
    await groupToggle.click();
    await fewer.waitFor();
    deepStrictEqual(await a.allTextContents(), names(seven, 'src/a.ts'));
    const nav = page.getByRole('complementary', { name: 'Repository navigation' });
    await nav.getByRole('tab', { name: 'Merged PRs', exact: true }).click();
    await nav.getByRole('list', { name: 'Merged PRs', exact: true }).getByRole('button', { name: /#8\b/ }).click();
    await page.waitForURL((target) => target.pathname === '/r/acme/app/pull/8');
    await report.locator('.overview-number').filter({ hasText: /^#8$/ }).waitFor();
    strictEqual(await groupToggle.getAttribute('aria-expanded'), 'false');
    await groupToggle.click();
    await a.first().waitFor();
    deepStrictEqual(await a.allTextContents(), names(eight, 'src/a.ts').slice(0, 6));
    await more.waitFor();
    const moreFiles = source.getByRole('button', { name: 'Show 1 more file', exact: true });
    await moreFiles.click();
    await moreFiles.waitFor({ state: 'hidden' });
    strictEqual(await source.locator('.overview-files > li').count(), 9);
    deepStrictEqual(await a.allTextContents(), names(eight, 'src/a.ts'));
    deepStrictEqual(await b.allTextContents(), names(eight, 'src/b.ts'));
    strictEqual(await more.count(), 0);
    strictEqual(await fewer.count(), 0);
    strictEqual(new URL(page.url()).pathname, '/r/acme/app/pull/8');
  } finally {
    await context.close();
  }
});


test('merged PR cards reuse the selected report count and read unknown neighboring counts', async (t) => {
  const fixture = createMergeRepo(t, {
    'src/a.ts': 'export const a = 1;',
    'src/b.ts': 'export const b = 1;',
  }, { 'src/a.ts': 'export const a = 2;' },
  { 'src/a.ts': 'export const a = 3;', 'src/b.ts': 'export const b = 2;' });
  const record = fixture.repository([[7, 0, 1], [8, 1, 2]]);
  const repository = {
    ...record, status: 'ready', branch: 'main', headRevision: fixture.commits[2],
    merges: record.merges.map((merge) => ({
      ...merge, status: 'ready' as const, mergedAt: '2024-01-0' + (merge.number - 6) + 'T00:00:00Z',
    })),
  };
  const store = openStore(':memory:', [repository]);
  const visitor = newVisitorId();
  store.add(visitor, 'acme', 'app');
  const server = createApp({ store, visitors: store, gitRoot: fixture.root, clientRoot: client.directory, graph: store.graph });
  await server.listen({ host: '127.0.0.1', port: 0 });
  t.after(async () => { await server.close(); store.close(); });
  const url = 'http://127.0.0.1:' + (server.server.address() as AddressInfo).port;
  const context = await browser.newContext({ viewport: { width: 1366, height: 768 }, reducedMotion: 'reduce' });
  await context.addCookies([{ name: visitorCookieName, value: visitor, url }]);
  const page = await context.newPage();
  page.setDefaultTimeout(30_000);
  const counts = new Map<number, number>();
  const repoPath = '/api/repositories/acme/app';
  page.on('request', (request) => {
    if (request.method() !== 'GET') return;
    const target = new URL(request.url());
    if (target.origin !== url) return;
    for (const number of [7, 8]) {
      if (target.pathname === repoPath + '/merges/' + number + '/inventory') {
        counts.set(number, (counts.get(number) ?? 0) + 1);
      }
    }
  });
  let releaseHistory!: () => void;
  const historyReady = new Promise<void>((resolve) => { releaseHistory = resolve; });
  let heldPages = 0;
  await page.route('**/api/repositories/acme/app/merges?**', async (route) => {
    const params = new URL(route.request().url()).searchParams;
    if (params.get('limit') === '50') {
      heldPages += 1;
      await historyReady;
    }
    await route.continue();
  });
  try {
    const historyRequest = page.waitForRequest((request) => {
      const target = new URL(request.url());
      return target.origin === url && target.pathname === repoPath + '/merges' && target.searchParams.get('limit') === '50';
    });
    const selectedView = page.waitForResponse((response) => {
      const target = new URL(response.url());
      return target.origin === url && target.pathname === repoPath + '/merges/8/view' && response.ok();
    });
    await page.goto(url + '/r/acme/app/pull/8/diff');
    await Promise.all([historyRequest, selectedView]);
    const report = page.getByRole('region', { name: 'Report dock' });
    await report.getByRole('tab', { name: 'Diff', selected: true }).waitFor();
    await report.getByText('2 changed paths', { exact: true }).waitFor();
    ok(heldPages > 0, 'history was held until the selected report was available');
    releaseHistory();
    const navigation = page.getByRole('complementary', { name: 'Repository navigation' });
    const list = navigation.getByRole('list', { name: 'Merged PRs', exact: true });
    const selected = list.locator('li[aria-posinset="1"]').getByRole('button', { name: /#8\b/ });
    const neighbor = list.getByRole('button', { name: /#7\b/ });
    await selected.locator('.merge-meta').filter({ hasText: /\b2 files\b/ }).waitFor();
    await neighbor.locator('.merge-meta').filter({ hasText: /\b1 file\b/ }).waitFor();
    strictEqual(await selected.getAttribute('aria-pressed'), 'true');
    strictEqual(counts.get(8) ?? 0, 0, 'selected report count needs no separate inventory request');
    strictEqual(counts.get(7), 1, 'unknown visible neighbor still loads its count');
    strictEqual(new URL(page.url()).pathname, '/r/acme/app/pull/8/diff');
  } finally {
    releaseHistory();
    await context.close();
  }
});


test('Overview opens only the exact direct Impact evidence for the chosen symbol', async (t) => {
  const fixture = createMergeRepo(t, {
    'src/a.ts': 'export function helper() {\n  return 1;\n}\n\nexport function old() {\n  return 0;\n}\n',
    'src/b.ts': 'export function helper() {\n  return 2;\n}\n',
  }, {
    'src/a.ts': 'export function helper() {\n  return 3;\n}\n',
    'src/b.ts': 'export function helper() {\n  return 4;\n}\n',
  });
  const repository = { ...fixture.repository([[7, 0, 1]]), status: 'ready', branch: 'main', headRevision: fixture.commits[1] };
  const store = openStore(':memory:', [repository]);
  const visitor = newVisitorId();
  store.add(visitor, 'acme', 'app');
  const server = createApp({ store, visitors: store, gitRoot: fixture.root, clientRoot: client.directory, graph: store.graph });
  await server.listen({ host: '127.0.0.1', port: 0 });
  t.after(async () => { await server.close(); store.close(); });
  const url = 'http://127.0.0.1:' + (server.server.address() as AddressInfo).port;
  const context = await browser.newContext({ viewport: { width: 1366, height: 768 }, reducedMotion: 'reduce' });
  await context.addCookies([{ name: visitorCookieName, value: visitor, url }]);
  const page = await context.newPage();
  page.setDefaultTimeout(30_000);
  let expandedReads = 0;
  page.on('request', (request) => {
    const target = new URL(request.url());
    if (target.origin === url && target.pathname.endsWith('/merges/7/impact') && target.searchParams.has('endpoint')) expandedReads += 1;
  });
  try {
    const response = await context.request.get(url + '/api/repositories/acme/app/merges/7/view');
    strictEqual(response.ok(), true);
    const { overview, impact } = await response.json() as { overview: OverviewReport; impact: ImpactReport };
    strictEqual(overview.state, 'available');
    strictEqual(impact.state, 'available');
    strictEqual(overview.repository, 'acme/app');
    strictEqual(impact.repository, 'acme/app');
    strictEqual(overview.merge, 7);
    strictEqual(impact.merge, 7);
    deepStrictEqual(overview.comparison, { before: fixture.commits[0], landed: fixture.commits[1] });
    deepStrictEqual(impact.comparison, overview.comparison);
    const cases = [
      { path: 'src/b.ts', name: 'helper', side: 'landed' as const },
      { path: 'src/a.ts', name: 'helper', side: 'landed' as const },
      { path: 'src/a.ts', name: 'old', side: 'removed' as const },
    ];
    const direct = cases.map(({ path, name, side }) => {
      const symbol = overview.symbols.find((entry) => entry.path === path)?.symbols.find((entry) => entry.name === name && entry.side === side);
      ok(symbol);
      const found = impact.findings.filter((finding) => finding.changed.id === symbol.id);
      strictEqual(found.length, 1);
      const { changed, traversal } = found[0];
      strictEqual(traversal, 'indexed');
      strictEqual(changed.scope, 'symbol');
      strictEqual(changed.path, path);
      strictEqual(changed.side, side === 'removed' ? 'before' : 'after');
      return changed;
    });
    strictEqual(new Set(direct.map((change) => change.id)).size, cases.length);
    await page.goto(url + '/r/acme/app/pull/7/impact');
    const dock = page.getByRole('region', { name: 'Report dock' });
    const impactPanel = dock.getByRole('tabpanel', { name: 'Impact', exact: true });
    const details = impactPanel.locator('.impact-report-context');
    await details.locator('summary').waitFor();
    if (await details.getAttribute('open') === null) await details.locator('summary').click();
    const group = impactPanel.locator('[data-distance="direct"]');
    const helper = (path: string, expanded = false) => group.getByRole('button', {
      name: (expanded ? 'Hide' : 'Show') + ' evidence for helper in ' + path, exact: true,
    });
    for (const path of ['src/a.ts', 'src/b.ts']) {
      const button = helper(path);
      const sourcePath = button.locator('.impact-item-path');
      await sourcePath.waitFor();
      strictEqual(await sourcePath.textContent(), path);
      await group.getByRole('button', { name: 'Show on map: helper in ' + path, exact: true }).waitFor();
    }
    const assertDirectEvidence = async (index: number) => {
      const path = cases[index].path;
      const selected = helper(path, true);
      await selected.waitFor();
      strictEqual(await selected.getAttribute('aria-expanded'), 'true');
      strictEqual(await group.locator('.impact-endpoint[aria-expanded="true"]').count(), 1);
      const other = index === 0 ? cases[1].path : cases[0].path;
      strictEqual(await helper(other).getAttribute('aria-expanded'), 'false');
      const evidence = group.getByRole('region', { name: 'Impact evidence for helper', exact: true });
      await evidence.getByRole('heading', { name: 'What changed', exact: true }).waitFor();
      strictEqual(await evidence.locator('p').first().locator('code').textContent(), path);
      const line = direct[index].lines?.after;
      ok(line);
      const source = evidence.getByRole('link', { name: 'After: line ' + line, exact: true });
      strictEqual(await source.getAttribute('href'), 'https://github.com/acme/app/blob/' + fixture.commits[1] + '/' + path + '#L' + line);
    };
    await helper('src/b.ts').press('Enter');
    await assertDirectEvidence(0);
    ok(await helper('src/b.ts', true).evaluate((el) => document.activeElement === el), 'keyboard evidence selection retains focus');
    await group.getByRole('button', { name: 'Show on map: helper in src/a.ts', exact: true }).click();
    await assertDirectEvidence(1);
    strictEqual(new URL(page.url()).pathname, '/r/acme/app/pull/7/impact');
    strictEqual(expandedReads, 0);
    await dock.getByRole('tab', { name: 'Overview', exact: true }).click();
    await page.waitForURL((address) => address.pathname === '/r/acme/app/pull/7');
    for (const [index, { path, name, side }] of cases.entries()) {
      const overviewPanel = dock.getByRole('tabpanel', { name: 'Overview', exact: true });
      const target = overviewPanel.getByRole('button', { name: 'View in Impact: ' + name + ' in ' + path + (side === 'removed' ? ' (removed)' : ''), exact: true });
      await target.press('Enter');
      await page.waitForURL((address) => address.pathname === '/r/acme/app/pull/7/impact');
      await dock.getByRole('tab', { name: 'Impact', selected: true }).waitFor();
      const panel = dock.getByRole('tabpanel', { name: 'Impact', exact: true });
      const directGroup = panel.locator('[data-distance="direct"]');
      const selected = directGroup.locator('.impact-endpoint[aria-expanded="true"]');
      await selected.waitFor();
      strictEqual(await selected.count(), 1);
      strictEqual(await selected.getAttribute('title'), path);
      await page.waitForFunction(() => document.activeElement?.matches('#report-impact-panel [data-distance="direct"] .impact-endpoint[aria-expanded="true"]'));
      const evidence = directGroup.getByRole('region', { name: 'Impact evidence for ' + name, exact: true });
      await evidence.getByRole('heading', { name: 'What changed', exact: true }).waitFor();
      strictEqual(await evidence.locator('p').first().locator('code').textContent(), path);
      const line = direct[index].lines?.[side === 'removed' ? 'before' : 'after'];
      ok(line);
      const label = (side === 'removed' ? 'Before' : 'After') + ': line ' + line;
      const revision = side === 'removed' ? fixture.commits[0] : fixture.commits[1];
      const source = evidence.getByRole('link', { name: label, exact: true });
      strictEqual(await source.getAttribute('href'), 'https://github.com/acme/app/blob/' + revision + '/' + path + '#L' + line);
      strictEqual(expandedReads, 0, 'direct navigation does not request a narrowed impact report');
      await dock.getByRole('tab', { name: 'Overview', exact: true }).click();
      await page.waitForURL((address) => address.pathname === '/r/acme/app/pull/7');
    }
  } finally {
    await context.close();
  }
});


test('a recorded non-default branch stays literal from history to its pinned Explorer tree', async (t) => {
  const fixture = createMergeRepo(t, {
    'src/default.ts': 'export const base = 1;',
  }, { 'src/release-only.ts': 'export const release = 2;' });
  const [defaultPin, trackedPin] = fixture.commits;
  const branch = 'Release/β-' + 'feature'.repeat(14);
  const checkout = join(fixture.root, 'acme', 'app.git');
  execFileSync('git', ['-C', checkout, 'update-ref', 'refs/heads/main', defaultPin]);
  execFileSync('git', ['-C', checkout, 'update-ref', 'refs/heads/' + branch, trackedPin]);
  const legacy = { owner: 'acme', name: 'legacy', defaultBranch: 'main', status: 'ready', merges: [] };
  const store = openStore(':memory:', [legacy]);
  // Record the completed local import using the same ordinary store operations as the importer.
  const imported = store.enqueueImport({ owner: 'acme', name: 'app', defaultBranch: 'main', branch }, 1);
  const job = store.claimJob(2, 1000);
  ok(job && job.id === imported.jobId && store.completeJob(job, 2));
  store.setBrowsable(imported.repositoryId, trackedPin);
  store.setRepositoryStatus(imported.repositoryId, 'ready');
  const visitor = newVisitorId();
  store.add(visitor, 'acme', 'app');
  store.add(visitor, 'acme', 'legacy');
  const server = createApp({ store, visitors: store, gitRoot: fixture.root, clientRoot: client.directory, graph: store.graph });
  await server.listen({ host: '127.0.0.1', port: 0 });
  t.after(async () => { await server.close(); store.close(); });
  const url = 'http://127.0.0.1:' + (server.server.address() as AddressInfo).port;
  const context = await browser.newContext({ viewport: { width: 1200, height: 768 } });
  await context.addCookies([{ name: visitorCookieName, value: visitor, url }]);
  await context.addInitScript(() => {
    const opened: { url: string; target?: string; features?: string }[] = [];
    Object.defineProperty(window, '__sourceOpenCalls', { value: opened });
    Object.defineProperty(window, 'open', {
      configurable: true,
      value: (source?: string | URL, target?: string, features?: string) => {
        opened.push({ url: String(source), target, features });
        return null;
      },
    });
  });
  const page = await context.newPage();
  page.setDefaultTimeout(30_000);
  let posts = 0;
  page.on('request', (request) => {
    const target = new URL(request.url());
    if (target.origin === url && target.pathname === '/api/repositories' && request.method() === 'POST') posts += 1;
  });
  try {
    const collection = await context.request.get(url + '/api/repositories');
    strictEqual(collection.ok(), true);
    const summaries = (await collection.json()).repositories as { id: string; branch?: string; defaultBranch: string; headRevision?: string }[];
    const tracked = summaries.find((record) => record.id === 'acme/app');
    ok(tracked);
    strictEqual(tracked.branch, branch);
    strictEqual(tracked.defaultBranch, 'main');
    strictEqual(tracked.headRevision, trackedPin);
    strictEqual(summaries.find((record) => record.id === 'acme/legacy')?.branch, undefined);
    await page.goto(url);
    const history = page.getByRole('region', { name: 'Previously opened' });
    const card = history.getByRole('button', { name: /^acme\/app\b/ });
    const legacyCard = history.getByRole('button', { name: /^acme\/legacy\b/ });
    await card.getByText(branch, { exact: true }).waitFor();
    strictEqual(await card.locator('.repository-card-meta').getAttribute('title'), 'Tracked branch: ' + branch);
    await legacyCard.getByText('Default: main', { exact: true }).waitFor();
    strictEqual(await legacyCard.locator('.repository-card-meta').getAttribute('title'), 'Default branch: main; tracked branch not recorded');
    const input = page.getByRole('textbox', { name: 'Public GitHub URL: repository or merged pull request', exact: true });
    await input.fill('acme/legacy');
    await page.getByText('Specify branch', { exact: true }).click();
    const metadata = page.getByRole('textbox', { name: 'Branch metadata', exact: true });
    await metadata.waitFor();
    strictEqual(await metadata.inputValue(), 'Default: main');
    strictEqual(await metadata.isEditable(), false);
    strictEqual(await metadata.getAttribute('title'), 'Default branch: main; tracked branch not recorded');
    await input.fill('acme/app');
    const recorded = page.getByRole('textbox', { name: 'Recorded branch', exact: true });
    await recorded.waitFor();
    strictEqual(await recorded.inputValue(), branch);
    strictEqual(await recorded.isEditable(), false);
    await card.click();
    await page.waitForURL((address) => address.pathname === '/r/acme/app');
    const explorer = page.getByRole('complementary', { name: 'Repository navigation' });
    const heading = explorer.getByRole('heading', { name: 'Tracked branch: ' + branch + '; recorded revision ' + trackedPin, exact: true });
    const status = page.getByRole('group', { name: 'Repository status', exact: true });
    const expected = { url: 'https://github.com/acme/app/blob/' + trackedPin + '/src/release-only.ts', target: '_blank', features: 'noopener,noreferrer' };
    for (let visit = 0; visit < 2; visit++) {
      const branchName = heading.getByText(branch, { exact: true });
      await branchName.waitFor();
      const revision = heading.getByText('Recorded ' + trackedPin.slice(0, 7), { exact: true });
      await revision.waitFor();
      strictEqual(await revision.getAttribute('title'), trackedPin);
      await page.evaluate(async () => { await document.fonts.ready; });
      ok(await explorer.evaluate((el) => Math.abs(el.getBoundingClientRect().width - 240) <= 1), 'the sidebar is at minimum desktop width');
      const geometry = await branchName.evaluate((el) => {
        const container = el.closest('.explorer-branch-heading');
        const revision = container?.querySelector('.explorer-revision');
        if (!container || !revision) return false;
        const bounds = container.getBoundingClientRect();
        const pin = revision.getBoundingClientRect();
        const range = document.createRange();
        range.selectNodeContents(el);
        const fragments = Array.from(range.getClientRects());
        return fragments.length > 1 && container.scrollWidth <= container.clientWidth + 1 && fragments.every((r) =>
          r.left >= bounds.left - 1 && r.right <= bounds.right + 1 && r.top >= bounds.top - 1 && r.bottom <= bounds.bottom + 1 &&
          (r.right <= pin.left + 1 || r.left >= pin.right - 1 || r.bottom <= pin.top + 1 || r.top >= pin.bottom - 1));
      });
      ok(geometry, 'long literal branch wraps without clipping or covering the exact recorded revision');
      await status.getByText(branch, { exact: true }).waitFor();
      strictEqual(await status.locator('.workspace-branch').getAttribute('title'), 'Tracked branch: ' + branch);
      const tree = explorer.locator('.explorer-viewport');
      await tree.getByRole('button', { name: 'src', exact: true }).click();
      const source = tree.getByRole('button', { name: 'Open source for src/release-only.ts on GitHub (new tab)', exact: true });
      await source.press('Enter');
      deepStrictEqual(await page.evaluate(() => Reflect.get(window, '__sourceOpenCalls')), [expected]);
      strictEqual(new URL(page.url()).pathname, '/r/acme/app');
      if (visit === 0) await page.reload();
    }
    strictEqual(posts, 0, 'opening and refreshing a saved branch does not reimport it');
  } finally {
    await context.close();
  }
});


test('a transient patch failure can be retried without leaving the selected PR file', async (t) => {
  const fixture = createMergeRepo(t, {
    'src/a.ts': 'export function alpha() {\n  return 1;\n}\n',
    'src/b.ts': 'export function beta() {\n  return 10;\n}\n',
  }, {
    'src/a.ts': 'export function alpha() {\n  return 2;\n}\n',
    'src/b.ts': 'export function beta() {\n  return 20;\n}\n',
  });
  const store = openStore(':memory:', [fixture.repository([[7, 0, 1]])]);
  const visitor = newVisitorId();
  store.add(visitor, 'acme', 'app');
  const server = createApp({ store, visitors: store, gitRoot: fixture.root, clientRoot: client.directory, graph: store.graph });
  await server.listen({ host: '127.0.0.1', port: 0 });
  t.after(async () => { await server.close(); store.close(); });
  const url = 'http://127.0.0.1:' + (server.server.address() as AddressInfo).port;
  const context = await browser.newContext({ viewport: { width: 1366, height: 768 }, reducedMotion: 'reduce' });
  await context.addCookies([{ name: visitorCookieName, value: visitor, url }]);
  // The spatial map independently reads a selected patch for its line counts.
  // Use the real 2D fallback so these requests measure the Diff panel alone.
  await context.addInitScript(() => {
    const getContext = HTMLCanvasElement.prototype.getContext;
    Object.defineProperty(HTMLCanvasElement.prototype, 'getContext', {
      configurable: true,
      value: function(this: HTMLCanvasElement, type: string, ...args: unknown[]) {
        return type === 'webgl' || type === 'webgl2' ? null : Reflect.apply(getContext, this, [type, ...args]);
      },
    });
  });
  const page = await context.newPage();
  page.setDefaultTimeout(30_000);
  const reads: string[] = [];
  let releaseRetry!: () => void;
  const retryGate = new Promise<void>((resolve) => { releaseRetry = resolve; });
  const diffAddress = (path: string) => '/r/acme/app/pull/7/diff?file=' + encodeURIComponent(path);
  const isDiff = (target: URL, path: string) => target.pathname === '/r/acme/app/pull/7/diff' && target.searchParams.get('file') === path;
  try {
    const inventoryResponse = await context.request.get(url + '/api/repositories/acme/app/merges/7/inventory');
    strictEqual(inventoryResponse.ok(), true);
    const inventory = await inventoryResponse.json();
    strictEqual(inventory.state, 'available');
    deepStrictEqual(inventory.comparison, { before: fixture.commits[0], landed: fixture.commits[1] });
    deepStrictEqual(inventory.files, [{ status: 'M', path: 'src/a.ts' }, { status: 'M', path: 'src/b.ts' }]);

    await page.route('**/api/repositories/acme/app/merges/7/files?**', async (route) => {
      strictEqual(route.request().method(), 'GET');
      const path = new URL(route.request().url()).searchParams.get('path');
      ok(path === 'src/a.ts' || path === 'src/b.ts');
      reads.push(path);
      const attempt = reads.filter((read) => read === path).length;
      if (path === 'src/a.ts' && attempt === 1) return route.fulfill({ status: 503, json: { error: 'Temporarily unavailable' } });
      if (path === 'src/a.ts' && attempt === 2) await retryGate;
      return route.continue();
    });

    await page.goto(url + diffAddress('src/a.ts'));
    const dock = page.getByRole('region', { name: 'Report dock' });
    const diff = dock.getByRole('tab', { name: 'Diff', selected: true });
    await diff.waitFor();
    await page.locator('.map3d-list .repository-map').waitFor();
    const patch = dock.locator('section.hunks');
    const a = dock.getByRole('button', { name: 'src/a.ts', exact: true });
    const b = dock.getByRole('button', { name: 'src/b.ts', exact: true });
    const retry = patch.getByRole('button', { name: 'Retry patch', exact: true });
    await patch.getByText('The patch service could not be reached.', { exact: true }).waitFor();
    await retry.waitFor();
    strictEqual(await patch.locator('h2 code').textContent(), 'src/a.ts');
    strictEqual(await a.getAttribute('aria-pressed'), 'true');
    strictEqual(await retry.getAttribute('aria-disabled'), 'false');
    deepStrictEqual(reads, ['src/a.ts']);

    const retryRequest = page.waitForRequest(request => {
      const target = new URL(request.url());
      return target.origin === url && target.pathname === '/api/repositories/acme/app/merges/7/files'
        && target.searchParams.get('path') === 'src/a.ts';
    });
    await retry.press('Enter');
    await retryRequest;
    strictEqual(await retry.getAttribute('aria-disabled'), 'true');
    strictEqual(await retry.evaluate(button => button === document.activeElement), true);
    await retry.press('Enter');
    strictEqual(await a.getAttribute('aria-pressed'), 'true');
    ok(isDiff(new URL(page.url()), 'src/a.ts'));
    releaseRetry();

    const added = patch.locator('.line-add .line-text code');
    const removed = patch.locator('.line-remove .line-text code');
    await added.filter({ hasText: 'return 2;' }).waitFor();
    deepStrictEqual((await added.allTextContents()).map(line => line.trim()), ['return 2;']);
    deepStrictEqual((await removed.allTextContents()).map(line => line.trim()), ['return 1;']);
    await retry.waitFor({ state: 'hidden' });
    await page.waitForFunction(() => document.activeElement?.matches('section.hunks[tabindex="-1"]'));
    deepStrictEqual(reads, ['src/a.ts', 'src/a.ts'], 'one initial read and one deliberate retry');
    strictEqual(await a.getAttribute('aria-pressed'), 'true');
    await diff.waitFor();
    ok(isDiff(new URL(page.url()), 'src/a.ts'));

    await b.click();
    await page.waitForURL(target => isDiff(target, 'src/b.ts'));
    await added.filter({ hasText: 'return 20;' }).waitFor();
    deepStrictEqual((await added.allTextContents()).map(line => line.trim()), ['return 20;']);
    deepStrictEqual((await removed.allTextContents()).map(line => line.trim()), ['return 10;']);
    strictEqual(await b.getAttribute('aria-pressed'), 'true');
    strictEqual(await retry.count(), 0);
    deepStrictEqual(reads, ['src/a.ts', 'src/a.ts', 'src/b.ts']);
  } finally {
    releaseRetry();
    await context.close();
  }
});


test('Impact changed file notes open the exact changed path in Diff', async (t) => {
  const a = 'docs/a/guide.md';
  const b = 'docs/b/guide.md';
  const fixture = createMergeRepo(t, {
    [a]: '# First guide\n## Setup\nFirst old instruction\n',
    [b]: '# Second guide\n## Usage\nSecond old instruction\n',
  }, {
    [a]: '# First guide\n## Setup\nFirst new instruction\n',
    [b]: '# Second guide\n## Usage\nSecond new instruction\n',
  });
  const repository = { ...fixture.repository([[7, 0, 1]]), status: 'ready', branch: 'main', headRevision: fixture.commits[1] };
  const store = openStore(':memory:', [repository]);
  const visitor = newVisitorId();
  store.add(visitor, 'acme', 'app');
  const server = createApp({ store, visitors: store, gitRoot: fixture.root, clientRoot: client.directory, graph: store.graph });
  await server.listen({ host: '127.0.0.1', port: 0 });
  t.after(async () => { await server.close(); store.close(); });
  const url = 'http://127.0.0.1:' + (server.server.address() as AddressInfo).port;
  const context = await browser.newContext({ viewport: { width: 1366, height: 768 }, reducedMotion: 'reduce' });
  await context.addCookies([{ name: visitorCookieName, value: visitor, url }]);
  // Only the report's selected-file patch should be read, not spatial map line counts.
  await context.addInitScript(() => {
    const getContext = HTMLCanvasElement.prototype.getContext;
    Object.defineProperty(HTMLCanvasElement.prototype, 'getContext', {
      configurable: true,
      value: function(this: HTMLCanvasElement, type: string, ...args: unknown[]) {
        return type === 'webgl' || type === 'webgl2' ? null : Reflect.apply(getContext, this, [type, ...args]);
      },
    });
  });
  await context.route('**/*', route => new URL(route.request().url()).origin === url ? route.continue() : route.abort());
  const page = await context.newPage();
  page.setDefaultTimeout(30_000);
  const reads: string[] = [];
  page.on('request', request => {
    const target = new URL(request.url());
    if (target.origin === url && target.pathname === '/api/repositories/acme/app/merges/7/files') {
      reads.push(target.searchParams.get('path') ?? '');
    }
  });
  try {
    const response = await context.request.get(url + '/api/repositories/acme/app/merges/7/view');
    strictEqual(response.ok(), true);
    const { files: inventory, impact } = await response.json() as { files: MergeInventory; impact: ImpactReport };
    strictEqual(inventory.state, 'available');
    deepStrictEqual(inventory.comparison, { before: fixture.commits[0], landed: fixture.commits[1] });
    deepStrictEqual(inventory.files, [{ status: 'M', path: a }, { status: 'M', path: b }]);
    strictEqual(impact.state, 'available');
    strictEqual(impact.repository, 'acme/app');
    strictEqual(impact.merge, 7);
    deepStrictEqual(impact.comparison, inventory.comparison);
    deepStrictEqual(impact.effects.find(section => section.group === 'docs')?.files.map(file => ({ path: file.path, lines: file.lines.map(line => line.text) })), [
      { path: a, lines: ['Changed headings: Setup'] },
      { path: b, lines: ['Changed headings: Usage'] },
    ]);

    await page.goto(url + '/r/acme/app/pull/7/impact');
    const dock = page.getByRole('region', { name: 'Report dock' });
    const details = dock.getByRole('tabpanel', { name: 'Impact', exact: true }).locator('.impact-report-context');
    await details.locator('summary').waitFor();
    if (await details.getAttribute('open') === null) await details.locator('summary').click();
    const notes = details.getByRole('region', { name: 'Changed file notes', exact: true });
    const actions = (path: string) => notes.getByRole('button', { name: 'Open file diff for ' + path, exact: true });
    await actions(a).waitFor();
    await actions(b).waitFor();
    await page.locator('.map3d-list .repository-map').waitFor();
    strictEqual(await notes.locator('.impact-effect').count(), 2);
    strictEqual(await notes.locator('.impact-effect ul button').count(), 0);
    deepStrictEqual(reads, [], 'displaying notes does not select a patch');

    await actions(b).press('Enter');
    await page.waitForURL(target => target.pathname === '/r/acme/app/pull/7/diff' && target.searchParams.get('file') === b);
    const diff = dock.getByRole('tab', { name: 'Diff', selected: true });
    await diff.waitFor();
    strictEqual(await diff.evaluate(tab => tab === document.activeElement), true);
    const patch = dock.locator('section.hunks');
    strictEqual(await patch.locator('h2 code').textContent(), b);
    strictEqual(await dock.getByRole('button', { name: b, exact: true }).getAttribute('aria-pressed'), 'true');
    strictEqual(await dock.getByRole('button', { name: a, exact: true }).getAttribute('aria-pressed'), 'false');
    const added = patch.locator('.line-add .line-text code');
    const removed = patch.locator('.line-remove .line-text code');
    await added.filter({ hasText: 'Second new instruction' }).waitFor();
    deepStrictEqual(await added.allTextContents(), ['Second new instruction']);
    deepStrictEqual(await removed.allTextContents(), ['Second old instruction']);
    deepStrictEqual(reads, [b], 'only the exact activated note opens a patch');
  } finally {
    await context.close();
  }
});


test('Impact file notes link recorded source lines to their exact comparison revisions', async (t) => {
  const path = 'package.json';
  const before = JSON.stringify({ name: 'app', version: '1.0.0', dependencies: { 'removed-only': '1.0.0', retained: '2.0.0' } }, null, 2) + '\n';
  const after = JSON.stringify({ name: 'app', version: '1.0.0', dependencies: { retained: '2.0.0', 'added-only': '3.0.0' } }, null, 2) + '\n';
  const fixture = createMergeRepo(t, { [path]: before }, { [path]: after });
  const repository = { ...fixture.repository([[7, 0, 1]]), status: 'ready', branch: 'main', headRevision: fixture.commits[1] };
  const store = openStore(':memory:', [repository]);
  const visitor = newVisitorId();
  store.add(visitor, 'acme', 'app');
  const server = createApp({ store, visitors: store, gitRoot: fixture.root, clientRoot: client.directory, graph: store.graph });
  await server.listen({ host: '127.0.0.1', port: 0 });
  t.after(async () => { await server.close(); store.close(); });
  const url = 'http://127.0.0.1:' + (server.server.address() as AddressInfo).port;
  const context = await browser.newContext({ viewport: { width: 1366, height: 768 }, reducedMotion: 'reduce' });
  await context.addCookies([{ name: visitorCookieName, value: visitor, url }]);
  await context.addInitScript(() => {
    const getContext = HTMLCanvasElement.prototype.getContext;
    Object.defineProperty(HTMLCanvasElement.prototype, 'getContext', {
      configurable: true,
      value: function(this: HTMLCanvasElement, type: string, ...args: unknown[]) {
        return type === 'webgl' || type === 'webgl2' ? null : Reflect.apply(getContext, this, [type, ...args]);
      },
    });
  });
  await context.route('**/*', route => new URL(route.request().url()).origin === url ? route.continue() : route.abort());
  const page = await context.newPage();
  page.setDefaultTimeout(30_000);
  try {
    const response = await context.request.get(url + '/api/repositories/acme/app/merges/7/view');
    strictEqual(response.ok(), true);
    const { files: inventory, impact } = await response.json() as { files: MergeInventory; impact: ImpactReport };
    strictEqual(inventory.state, 'available');
    deepStrictEqual(inventory.files, [{ status: 'M', path }]);
    strictEqual(impact.state, 'available');
    strictEqual(impact.repository, 'acme/app');
    strictEqual(impact.merge, 7);
    deepStrictEqual(impact.comparison, { before: fixture.commits[0], landed: fixture.commits[1] });
    deepStrictEqual(inventory.comparison, impact.comparison);
    const file = impact.effects.find(section => section.group === 'manifest')?.files.find(entry => entry.path === path);
    ok(file);
    const cases = [
      { side: 'Before', text: 'Removed removed-only 1.0.0 (runtime)', line: 5, revision: fixture.commits[0], content: '    "removed-only": "1.0.0",' },
      { side: 'After', text: 'Added added-only 3.0.0 (runtime)', line: 6, revision: fixture.commits[1], content: '    "added-only": "3.0.0"' },
    ];
    strictEqual(file.lines.length, cases.length);
    for (const expected of cases) {
      deepStrictEqual(file.lines.find(line => line.text === expected.text), {
        text: expected.text, path, line: expected.line, revision: expected.revision,
      });
      const blob = execFileSync('git', ['-C', join(fixture.root, 'acme', 'app.git'), 'show', expected.revision + ':' + path], { encoding: 'utf8' });
      strictEqual(blob.split('\n')[expected.line - 1], expected.content);
    }

    await page.goto(url + '/r/acme/app/pull/7/impact');
    const dock = page.getByRole('region', { name: 'Report dock' });
    const details = dock.getByRole('tabpanel', { name: 'Impact', exact: true }).locator('.impact-report-context');
    await details.locator('summary').waitFor();
    if (await details.getAttribute('open') === null) await details.locator('summary').click();
    const note = details.locator('.impact-effect[data-effect-path="package.json"]');
    await note.waitFor();
    for (const expected of cases) {
      const source = note.getByRole('link', { name: expected.side + ': ' + path + ':' + expected.line, exact: true });
      await source.waitFor();
      strictEqual(await source.getAttribute('href'), 'https://github.com/acme/app/blob/' + expected.revision + '/' + path + '#L' + expected.line);
      strictEqual(await source.getAttribute('title'), expected.revision);
      strictEqual(await source.getAttribute('target'), '_blank');
      strictEqual(await source.getAttribute('rel'), 'noreferrer');
      await source.focus();
      strictEqual(await source.evaluate(link => link === document.activeElement), true);
    }
    strictEqual(await note.getByRole('link').count(), cases.length);
    await note.getByRole('button', { name: 'Open file diff for ' + path, exact: true }).waitFor();
    strictEqual(new URL(page.url()).pathname, '/r/acme/app/pull/7/impact');
  } finally {
    await context.close();
  }
});


test('the 3D map uses recorded positive line counts before opening a historical PR patch', async (t) => {
  const a = 'docs/a.md';
  const b = 'docs/b.md';
  const fixture = createMergeRepo(t, {
    [a]: 'First old instruction\nStable line\n',
    [b]: 'Second old instruction\n',
  }, {
    [a]: 'First new instruction\nStable line\nFirst extra instruction\n',
    [b]: 'Second new instruction\n',
  }, {
    [a]: 'Later revision\n',
  });
  const repository = { ...fixture.repository([[7, 0, 1], [8, 1, 2]]), status: 'ready', branch: 'main', headRevision: fixture.commits[2] };
  const store = openStore(':memory:', [repository]);
  const visitor = newVisitorId();
  store.add(visitor, 'acme', 'app');
  const server = createApp({ store, visitors: store, gitRoot: fixture.root, clientRoot: client.directory, graph: store.graph });
  await server.listen({ host: '127.0.0.1', port: 0 });
  t.after(async () => { await server.close(); store.close(); });
  const url = 'http://127.0.0.1:' + (server.server.address() as AddressInfo).port;
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, reducedMotion: 'reduce' });
  await context.addCookies([{ name: visitorCookieName, value: visitor, url }]);
  await context.route('**/*', route => new URL(route.request().url()).origin === url ? route.continue() : route.abort());
  const page = await context.newPage();
  page.setDefaultTimeout(30_000);
  const reads: Array<{ merge: string; path: string | null }> = [];
  page.on('request', request => {
    const target = new URL(request.url());
    const match = target.origin === url && /^\/api\/repositories\/acme\/app\/merges\/(\d+)\/files$/.exec(target.pathname);
    if (match) reads.push({ merge: match[1], path: target.searchParams.get('path') });
  });
  const viewUrl = url + '/api/repositories/acme/app/merges/7/view';
  try {
    // Real Git numstat and actual patch hunks must agree on the historical comparison.
    const view = await context.request.get(viewUrl);
    strictEqual(view.ok(), true);
    const { files: inventory } = await view.json() as { files: MergeInventory };
    strictEqual(inventory.state, 'available');
    strictEqual(inventory.repository, 'acme/app');
    strictEqual(inventory.merge, 7);
    deepStrictEqual(inventory.comparison, { before: fixture.commits[0], landed: fixture.commits[1] });
    deepStrictEqual(inventory.files, [{ path: a, status: 'M' }, { path: b, status: 'M' }]);
    deepStrictEqual(inventory.lineCounts, { [a]: { added: 2, removed: 1 }, [b]: { added: 1, removed: 1 } });
    for (const path of [a, b] as const) {
      const response = await context.request.get(url + '/api/repositories/acme/app/merges/7/files?' + new URLSearchParams({ path }));
      strictEqual(response.ok(), true);
      const patch = await response.json() as FilePatch;
      strictEqual(patch.state, 'available');
      const lines = patch.hunks.flatMap(hunk => hunk.lines);
      deepStrictEqual({ added: lines.filter(line => line.kind === 'add').length, removed: lines.filter(line => line.kind === 'remove').length }, inventory.lineCounts![path]);
    }
    // Keep the real view intact except for one absent count, to exercise its original patch fallback.
    await page.route('**/api/repositories/acme/app/merges/7/view', async route => {
      const response = await route.fetch();
      strictEqual(response.ok(), true);
      const body = await response.json() as { files: MergeInventory };
      strictEqual(body.files.state, 'available');
      deepStrictEqual(body.files.comparison, inventory.comparison);
      deepStrictEqual(body.files.lineCounts, inventory.lineCounts);
      const lineCounts = { ...body.files.lineCounts };
      delete lineCounts[b];
      await route.fulfill({ response, json: { ...body, files: { ...body.files, lineCounts } } });
    });

    await page.goto(url + '/r/acme/app/pull/7');
    const map = page.locator('.map3d[data-ready="true"][data-mode="3d"][data-highlight="true"]');
    await map.locator('canvas').waitFor();
    const dock = page.getByRole('region', { name: 'Report dock' });
    await dock.getByRole('tab', { name: 'Overview', selected: true }).waitFor();
    const card = map.getByRole('region', { name: 'Selected file', exact: true });
    const inspect = async (path: string) => {
      await map.getByRole('button', { name: /^Explore map:/ }).click();
      const navigator = map.getByRole('dialog', { name: 'Explore visible map' });
      await navigator.getByRole('textbox', { name: 'Find visible files or folders' }).fill(path);
      await navigator.getByRole('button', { name: 'Inspect file ' + path, exact: true }).click();
      await card.getByText(path, { exact: true }).waitFor();
    };
    await inspect(a);
    await card.getByTitle('Recorded line counts', { exact: true }).waitFor();
    strictEqual(await card.getByRole('link', { name: 'Open source', exact: true }).getAttribute('href'),
      'https://github.com/acme/app/blob/' + fixture.commits[1] + '/' + a);
    strictEqual(await card.locator('.map3d-added').textContent(), '+2');
    strictEqual(await card.locator('.map3d-removed').textContent(), '\u22121');
    deepStrictEqual(reads, [], 'the selected map card uses the recorded count, not a full patch request');
    strictEqual(new URL(page.url()).pathname, '/r/acme/app/pull/7');

    await card.getByRole('button', { name: 'Open diff', exact: true }).click();
    await page.waitForURL(target => target.pathname === '/r/acme/app/pull/7/diff' && target.searchParams.get('file') === a);
    await dock.getByRole('tab', { name: 'Diff', selected: true }).waitFor();
    const patch = dock.locator('section.hunks');
    strictEqual(await patch.locator('h2 code').textContent(), a);
    const added = patch.locator('.line-add .line-text code');
    const removed = patch.locator('.line-remove .line-text code');
    await added.filter({ hasText: 'First extra instruction' }).waitFor();
    deepStrictEqual(await added.allTextContents(), ['First new instruction', 'First extra instruction']);
    deepStrictEqual(await removed.allTextContents(), ['First old instruction']);
    deepStrictEqual(reads, [{ merge: '7', path: a }], 'only opening Diff reads the known-count file patch');

    await inspect(b);
    await card.locator('.map3d-added').waitFor();
    strictEqual(await card.locator('.map3d-added').textContent(), '+1');
    strictEqual(await card.locator('.map3d-removed').textContent(), '\u22121');
    strictEqual(await card.getByTitle('Recorded line counts', { exact: true }).count(), 0);
    deepStrictEqual(reads, [{ merge: '7', path: a }, { merge: '7', path: b }], 'the unknown count retains the original patch fallback');
    strictEqual(new URL(page.url()).searchParams.get('file'), a, 'inspecting another map node leaves the selected historical Diff unchanged');
  } finally {
    await context.close();
  }
});


test('Diff steps expose the active hunk at both exact source revisions', async (t) => {
  const path = 'docs/guide #.md';
  const beforeRows = Array.from({ length: 36 }, (_, index) => 'Guide line ' + (index + 1));
  const afterRows = [...beforeRows];
  afterRows.splice(5, 1, 'Replacement at six', 'New line after six');
  afterRows[26] = 'Replacement at twenty-six';
  const fixture = createMergeRepo(t, { [path]: beforeRows.join('\n') + '\n' }, { [path]: afterRows.join('\n') + '\n' });
  const repository = { ...fixture.repository([[7, 0, 1]]), status: 'ready', branch: 'main', headRevision: fixture.commits[1] };
  const store = openStore(':memory:', [repository]);
  const visitor = newVisitorId();
  store.add(visitor, 'acme', 'app');
  const server = createApp({ store, visitors: store, gitRoot: fixture.root, clientRoot: client.directory, graph: store.graph });
  await server.listen({ host: '127.0.0.1', port: 0 });
  t.after(async () => { await server.close(); store.close(); });
  const url = 'http://127.0.0.1:' + (server.server.address() as AddressInfo).port;
  const context = await browser.newContext({ viewport: { width: 1366, height: 768 }, reducedMotion: 'reduce' });
  await context.addCookies([{ name: visitorCookieName, value: visitor, url }]);
  await context.addInitScript(() => {
    const getContext = HTMLCanvasElement.prototype.getContext;
    Object.defineProperty(HTMLCanvasElement.prototype, 'getContext', {
      configurable: true,
      value: function(this: HTMLCanvasElement, type: string, ...args: unknown[]) {
        return type === 'webgl' || type === 'webgl2' ? null : Reflect.apply(getContext, this, [type, ...args]);
      },
    });
  });
  await context.route('**/*', route => new URL(route.request().url()).origin === url ? route.continue() : route.abort());
  const page = await context.newPage();
  page.setDefaultTimeout(30_000);
  const reads: string[] = [];
  page.on('request', request => {
    const target = new URL(request.url());
    if (target.origin === url && target.pathname === '/api/repositories/acme/app/merges/7/files') {
      reads.push(target.searchParams.get('path') ?? '');
    }
  });
  const address = '/r/acme/app/pull/7/diff?file=' + encodeURIComponent(path);
  try {
    // Read the real comparison once through the fixture API to establish its actual ranges.
    const response = await context.request.get(url + '/api/repositories/acme/app/merges/7/files?path=' + encodeURIComponent(path));
    strictEqual(response.ok(), true);
    const patch = await response.json() as FilePatchResponse;
    strictEqual(patch.state, 'available');
    strictEqual(patch.repository, 'acme/app');
    strictEqual(patch.merge, 7);
    strictEqual(patch.path, path);
    deepStrictEqual(patch.comparison, { before: fixture.commits[0], landed: fixture.commits[1] });
    deepStrictEqual(patch.hunks.map(hunk => [hunk.oldStart, hunk.oldLines, hunk.newStart, hunk.newLines]), [[3, 7, 3, 8], [23, 7, 24, 7]]);
    const blobRows = fixture.commits.map(revision => execFileSync('git', [
      '-C', join(fixture.root, 'acme', 'app.git'), 'show', revision + ':' + path,
    ], { encoding: 'utf8' }).split('\n'));
    for (const hunk of patch.hunks) {
      deepStrictEqual(hunk.lines.filter(line => line.oldLine !== null).map(line => line.text), blobRows[0].slice(hunk.oldStart - 1, hunk.oldStart - 1 + hunk.oldLines));
      deepStrictEqual(hunk.lines.filter(line => line.newLine !== null).map(line => line.text), blobRows[1].slice(hunk.newStart - 1, hunk.newStart - 1 + hunk.newLines));
    }

    await page.goto(url + address);
    const dock = page.getByRole('region', { name: 'Report dock' });
    const diff = dock.getByRole('tab', { name: 'Diff', selected: true });
    await diff.waitFor();
    await page.locator('.map3d-list .repository-map').waitFor();
    const steps = dock.getByRole('group', { name: 'Step through hunks' });
    const sources = dock.getByRole('group', { name: 'Active hunk source' });
    const assertSource = async (index: number) => {
      const hunk = patch.hunks[index];
      await steps.getByText('Hunk ' + (index + 1) + ' of 2', { exact: true }).waitFor();
      strictEqual(await dock.locator('table.hunk[aria-current="true"]').getAttribute('data-hunk'), String(index));
      for (const [label, revision, start, count] of [
        ['Before', fixture.commits[0], hunk.oldStart, hunk.oldLines],
        ['Landed', fixture.commits[1], hunk.newStart, hunk.newLines],
      ] as const) {
        const end = start + count - 1;
        const link = sources.getByRole('link', { name: label + ': lines ' + start + '–' + end, exact: true });
        await link.waitFor();
        strictEqual(await link.getAttribute('href'), 'https://github.com/acme/app/blob/' + revision + '/docs/guide%20%23.md#L' + start + '-L' + end);
        strictEqual(await link.getAttribute('target'), '_blank');
        strictEqual(await link.getAttribute('rel'), 'noreferrer');
        await link.focus();
        strictEqual(await link.evaluate(element => element === document.activeElement), true);
      }
      strictEqual(await sources.getByRole('link').count(), 2);
      strictEqual(await dock.getByRole('button', { name: path, exact: true }).getAttribute('aria-pressed'), 'true');
      strictEqual(new URL(page.url()).pathname, '/r/acme/app/pull/7/diff');
      strictEqual(new URL(page.url()).searchParams.get('file'), path);
      deepStrictEqual(reads, [path], 'stepping does not read another patch');
    };
    await assertSource(0);
    await steps.getByRole('button', { name: 'Next hunk' }).press('Enter');
    await assertSource(1);
    await steps.getByRole('button', { name: 'Previous hunk' }).press('Enter');
    await assertSource(0);
  } finally {
    await context.close();
  }
});


test('the 2D map retries the displayed folder and opens exact source and PR Diff', async (t) => {
  const fixture = createMergeRepo(t, {
    'README.md': 'original',
    'src/change.ts': 'export const value = 1;',
    'src/space #.ts': 'export const stable = 3;',
  }, { 'src/change.ts': 'export const value = 2;' }, { 'src/change.ts': 'export const value = 99;', 'src/space #.ts': 'export const stable = 4;' });
  const repository = { ...fixture.repository([[7, 0, 1], [8, 1, 2]]), status: 'ready', branch: 'main', headRevision: fixture.commits[2] };
  const store = openStore(':memory:', [repository]);
  const visitor = newVisitorId();
  store.add(visitor, 'acme', 'app');
  const server = createApp({ store, visitors: store, gitRoot: fixture.root, clientRoot: client.directory, graph: store.graph });
  await server.listen({ host: '127.0.0.1', port: 0 });
  t.after(async () => { await server.close(); store.close(); });
  const url = 'http://127.0.0.1:' + (server.server.address() as AddressInfo).port;
  const context = await browser.newContext({ viewport: { width: 1366, height: 768 }, reducedMotion: 'reduce' });
  await context.addCookies([{ name: visitorCookieName, value: visitor, url }]);
  await context.addInitScript(() => {
    const getContext = HTMLCanvasElement.prototype.getContext;
    Object.defineProperty(HTMLCanvasElement.prototype, 'getContext', {
      configurable: true,
      value: function(this: HTMLCanvasElement, type: string, ...args: unknown[]) {
        return type === 'webgl' || type === 'webgl2' ? null : Reflect.apply(getContext, this, [type, ...args]);
      },
    });
    const opened: { url: string; target?: string; features?: string }[] = [];
    Object.defineProperty(window, '__sourceOpenCalls', { value: opened });
    Object.defineProperty(window, 'open', {
      configurable: true,
      value: (source?: string | URL, target?: string, features?: string) => {
        opened.push({ url: String(source), target, features });
        return null;
      },
    });
  });
  const page = await context.newPage();
  page.setDefaultTimeout(30_000);
  let posts = 0;
  page.on('request', (request) => {
    const target = new URL(request.url());
    if (target.origin === url && target.pathname === '/api/repositories' && request.method() === 'POST') posts += 1;
  });
  let armed = false;
  const reads: string[] = [];
  let releaseRetry!: () => void;
  const retryGate = new Promise<void>((resolve) => { releaseRetry = resolve; });
  try {
    await page.route('**/api/repositories/acme/app/tree?**', async (route) => {
      const query = new URL(route.request().url()).searchParams;
      if (!armed || query.get('path') !== 'src') return route.continue();
      strictEqual(route.request().method(), 'GET');
      strictEqual(query.get('revision'), fixture.commits[2]);
      reads.push(query.get('path') + '@' + query.get('revision'));
      if (reads.length === 1) return route.fulfill({ status: 503, json: { error: 'Temporarily unavailable' } });
      if (reads.length === 2) await retryGate;
      return route.continue();
    });
    strictEqual(fixture.commits[1] === fixture.commits[2], false);
    await page.goto(url + '/r/acme/app/pull/7');
    const map = page.locator('.map3d-list .repository-map');
    const folder = map.getByRole('button', { name: /src, folder/ });
    await folder.waitFor();
    armed = true;
    await folder.click();
    const retry = map.getByRole('button', { name: 'Retry reading src', exact: true });
    await retry.waitFor();
    strictEqual(await map.locator('[aria-current="page"]').textContent(), 'src');
    await map.getByText('Repository tree unavailable', { exact: true }).waitFor();
    const expectedRead = 'src@' + fixture.commits[2];
    deepStrictEqual(reads, [expectedRead]);
    await retry.press('Enter');
    await map.locator('button[aria-disabled="true"]').waitFor();
    await retry.press('Enter');
    releaseRetry();
    const source = map.getByRole('button', { name: 'Open source for src/space #.ts on GitHub (new tab)', exact: true });
    const changed = map.getByRole('button', { name: 'change.ts, modified file', exact: true });
    await source.waitFor();
    await changed.waitFor();
    await page.waitForFunction(() => document.activeElement?.getAttribute('data-path') === 'src/change.ts');
    deepStrictEqual(reads, [expectedRead, expectedRead]);
    const opened = () => page.evaluate(() => Reflect.get(window, '__sourceOpenCalls') as
      { url: string; target?: string; features?: string }[]);
    await source.click();
    await source.press('Enter');
    const expected = { url: 'https://github.com/acme/app/blob/' + fixture.commits[2] + '/src/space%20%23.ts', target: '_blank', features: 'noopener,noreferrer' };
    deepStrictEqual(await opened(), [expected, expected]);
    strictEqual(new URL(page.url()).pathname, '/r/acme/app/pull/7');
    await changed.press('Enter');
    const dock = page.getByRole('region', { name: 'Report dock' });
    await dock.getByRole('tab', { name: 'Diff', selected: true }).waitFor();
    await page.waitForURL((target) => target.pathname === '/r/acme/app/pull/7/diff' && target.searchParams.get('file') === 'src/change.ts');
    await dock.getByText('export const value = 2;', { exact: false }).first().waitFor();
    strictEqual(await dock.getByText('export const value = 99;', { exact: false }).count(), 0);
    strictEqual(posts, 0);
    deepStrictEqual(reads, [expectedRead, expectedRead]);
  } finally {
    releaseRetry();
    await context.close();
  }
});


test('package map describes sampled links without claiming complete dependencies', async (t) => {
  const fixture = createMergeRepo(t, {
    'package.json': JSON.stringify({ private: true, workspaces: ['packages/*'] }),
    'packages/core/package.json': JSON.stringify({ name: '@fixture/core' }),
    'packages/core/index.ts': 'export const value = 1;',
    'packages/client/package.json': JSON.stringify({ name: '@fixture/client', dependencies: { '@fixture/core': '*' } }),
    'packages/client/index.ts': 'export const client = 1;',
    'packages/tool/package.json': JSON.stringify({ name: '@fixture/tool' }),
    'packages/tool/tsconfig.json': JSON.stringify({ references: [{ path: '../client' }] }),
    'packages/tool/index.ts': 'export const tool = 1;',
    'packages/idle/package.json': JSON.stringify({ name: '@fixture/idle' }),
    'packages/idle/index.ts': 'export const idle = 1;',
  }, { 'packages/core/index.ts': 'export const value = 2;' });
  const repository = { ...fixture.repository([[7, 0, 1]]), status: 'ready', branch: 'main', headRevision: fixture.commits[1] };
  const store = openStore(':memory:', [repository]);
  const visitor = newVisitorId();
  store.add(visitor, 'acme', 'app');
  const server = createApp({ store, visitors: store, gitRoot: fixture.root, clientRoot: client.directory, graph: store.graph });
  await server.listen({ host: '127.0.0.1', port: 0 });
  t.after(async () => { await server.close(); store.close(); });
  const url = 'http://127.0.0.1:' + (server.server.address() as AddressInfo).port;
  const context = await browser.newContext({ viewport: { width: 1366, height: 768 }, reducedMotion: 'reduce' });
  await context.addCookies([{ name: visitorCookieName, value: visitor, url }]);
  const page = await context.newPage();
  page.setDefaultTimeout(30_000);
  const maps = new Map<string, PackageMap>();
  try {
    await page.route('**/api/repositories/acme/app/map?**', async (route) => {
      const query = new URL(route.request().url()).searchParams;
      strictEqual(query.get('revision'), fixture.commits[1]);
      const response = await route.fetch();
      strictEqual(response.ok(), true);
      const map = await response.json() as PackageMap;
      strictEqual(map.totalPackages, 4);
      strictEqual(map.partial, undefined);
      strictEqual(map.aggregated, undefined);
      ok(map.totalFiles < 20_000);
      deepStrictEqual(map.edges.map(({ from, to, weight }) => [from, to, weight]).sort(), [
        ['packages/client', 'packages/core', 1],
        ['packages/tool', 'packages/client', 0],
      ]);
      maps.set(query.get('merge') ?? 'base', map);
      // Only change the presentation threshold; package nodes, edges and PR roles are genuine Git data.
      await route.fulfill({ response, json: { ...map, totalFiles: 20_221 } });
    });
    const disclosure = 'Package links are inferred from available manifests, project references and sampled source files; this is not a complete dependency analysis.';
    const map = page.locator('.package-map');
    await page.goto(url + '/r/acme/app');
    await map.getByText(disclosure, { exact: true }).waitFor();
    ok(maps.has('base'));
    await page.goto(url + '/r/acme/app/pull/7');
    await map.getByText(disclosure + ' PR highlighting identifies possible dependents within two detected links.', { exact: true }).waitFor();
    const overlay = maps.get('7');
    ok(overlay);
    strictEqual(overlay.nodes.find((node) => node.id === 'packages/core')?.role, 'changed');
    for (const id of ['client', 'tool']) {
      strictEqual(overlay.nodes.find((node) => node.id === 'packages/' + id)?.role, 'dependent');
      const button = map.locator('button[data-package="packages/' + id + '"]');
      await button.getByText('Possible dependent', { exact: true }).waitFor();
      match(await button.getAttribute('aria-label') ?? '', /possible dependent through detected package links$/);
    }
    strictEqual(overlay.nodes.find((node) => node.id === 'packages/idle')?.role, undefined);
    await map.getByText(/2 possible dependents identified through detected links/).waitFor();
    const core = map.getByRole('region', { name: 'Files of @fixture/core', exact: true });
    await core.getByText('Detected references from: @fixture/client', { exact: true }).waitFor();
    const changed = core.getByRole('button', { name: 'index.ts, modified file', exact: true });
    await changed.waitFor();
    await map.locator('button[data-package="packages/client"]').click();
    const client = map.getByRole('region', { name: 'Files of @fixture/client', exact: true });
    await client.getByText('Detected references to: @fixture/core', { exact: true }).waitFor();
    await client.getByText('Detected references from: @fixture/tool', { exact: true }).waitFor();
    await map.locator('button[data-package="packages/tool"]').click();
    await map.getByRole('region', { name: 'Files of @fixture/tool', exact: true }).getByText('Detected references to: @fixture/client', { exact: true }).waitFor();
    await map.locator('button[data-package="packages/idle"]').click();
    await map.getByRole('region', { name: 'Files of @fixture/idle', exact: true }).getByText('No package links detected for this package in this map.', { exact: true }).waitFor();
    await changed.click();
    await page.waitForURL((target) => target.pathname === '/r/acme/app/pull/7/diff' && target.searchParams.get('file') === 'packages/core/index.ts');
  } finally {
    await context.close();
  }
});


test('package file pages retain evidence and retry the same offset after failures', async (t) => {
  const fixture = createMergeRepo(t, {
    'packages/core/a.ts': 'export const a = 1;',
    'packages/core/b.ts': 'export const b = 1;',
    'packages/core/c.ts': 'export const c = 1;',
  }, { 'packages/core/a.ts': 'export const a = 2;' });
  const repository = { ...fixture.repository([[7, 0, 1]]), status: 'ready', branch: 'main', headRevision: fixture.commits[1] };
  const store = openStore(':memory:', [repository]);
  const visitor = newVisitorId();
  store.add(visitor, 'acme', 'app');
  // Small real file pages; the synthetic large-map response selects the package presentation.
  const server = createApp({ store, visitors: store, gitRoot: fixture.root, clientRoot: client.directory,
    graph: store.graph, mapNodeCap: 2 });
  await server.listen({ host: '127.0.0.1', port: 0 });
  t.after(async () => { await server.close(); store.close(); });
  const url = 'http://127.0.0.1:' + (server.server.address() as AddressInfo).port;
  const context = await browser.newContext({ viewport: { width: 1366, height: 768 }, reducedMotion: 'reduce' });
  await context.addCookies([{ name: visitorCookieName, value: visitor, url }]);
  const page = await context.newPage();
  page.setDefaultTimeout(30_000);
  const offsets: number[] = [];
  const attempts = new Map<number, number>();
  let releaseRetry!: () => void;
  const retryGate = new Promise<void>((resolve) => { releaseRetry = resolve; });
  try {
    await page.route('**/map?**', async (route) => {
      const query = new URL(route.request().url()).searchParams;
      strictEqual(query.get('revision'), fixture.commits[1]);
      const pkg = { id: 'packages/core', label: 'Core', kind: 'package', fileCount: 20_221 };
      await route.fulfill({ json: { repository: 'acme/app', revision: fixture.commits[1], totalFiles: 20_221, totalPackages: 1, edges: [],
        nodes: [query.has('merge') ? { ...pkg, role: 'changed', highlighted: true, changedFiles: 1 } : pkg] } });
    });
    await page.route('**/map/files?**', async (route) => {
      const query = new URL(route.request().url()).searchParams;
      strictEqual(route.request().method(), 'GET');
      strictEqual(query.get('revision'), fixture.commits[1]);
      strictEqual(query.get('package'), 'packages/core');
      const offset = Number(query.get('offset'));
      ok(offset === 0 || offset === 2);
      offsets.push(offset);
      const attempt = (attempts.get(offset) ?? 0) + 1;
      attempts.set(offset, attempt);
      if (attempt === 1) {
        await route.fulfill({ status: 503, json: { error: 'The package file listing did not finish. Try again.' } });
        return;
      }
      if (offset === 2) await retryGate;
      // Successful responses come from the real local Git read and page size.
      await route.continue();
    });
    await page.goto(url + '/r/acme/app/pull/7');
    const detail = page.getByRole('region', { name: 'Files of Core', exact: true });
    const changed = detail.getByRole('button', { name: 'a.ts, modified file', exact: true });
    const rows = detail.locator('.package-files > li');
    const retry = detail.getByRole('button', { name: 'Retry files', exact: true });
    const more = detail.getByRole('button', { name: 'Show more files', exact: true });
    await retry.waitFor();
    await changed.waitFor();
    deepStrictEqual(await rows.allTextContents(), ['a.ts']);
    await retry.press('Enter');
    await more.waitFor();
    deepStrictEqual(await rows.allTextContents(), ['a.ts', 'b.ts']);
    strictEqual(await more.evaluate((button) => button === document.activeElement), true);
    await more.press('Enter');
    await retry.waitFor();
    deepStrictEqual(await rows.allTextContents(), ['a.ts', 'b.ts']);
    await changed.waitFor();
    const retryRequest = page.waitForRequest((request) => {
      const target = new URL(request.url());
      return target.origin === url && target.pathname.endsWith('/map/files') && target.searchParams.get('offset') === '2';
    });
    await retry.press('Enter');
    await retryRequest;
    await detail.locator('button.explorer-more[aria-disabled="true"]').waitFor();
    strictEqual(await retry.getAttribute('aria-disabled'), 'true');
    await retry.press('Enter');
    deepStrictEqual(await rows.allTextContents(), ['a.ts', 'b.ts']);
    releaseRetry();
    await rows.filter({ hasText: 'c.ts' }).waitFor();
    deepStrictEqual(await rows.allTextContents(), ['a.ts', 'b.ts', 'c.ts']);
    await retry.waitFor({ state: 'hidden' });
    strictEqual(await more.count(), 0);
    deepStrictEqual(offsets, [0, 0, 2, 2]);
    await page.waitForFunction(() => document.activeElement?.matches('.package-detail[data-package-detail="packages/core"] h3'));
    strictEqual(new URL(page.url()).pathname, '/r/acme/app/pull/7');
    await changed.click();
    const dock = page.getByRole('region', { name: 'Report dock' });
    await dock.getByRole('tab', { name: 'Diff', selected: true }).waitFor();
    await page.waitForURL((target) => target.pathname === '/r/acme/app/pull/7/diff' && target.searchParams.get('file') === 'packages/core/a.ts');
  } finally {
    releaseRetry();
    await context.close();
  }
});


test('Explorer keeps the exact landed tree reachable for an available zero-change PR', async (t) => {
  const fixture = createMergeRepo(t, {
    'README.md': 'original',
    'src/stable.ts': 'export const stable = 1;',
  }, { 'README.md': 'temporary' }, { 'README.md': 'original' }, { 'README.md': 'later' });
  const repository = { ...fixture.repository([[7, 0, 2], [8, 2, 3]]), status: 'ready', branch: 'main', headRevision: fixture.commits[3] };
  const store = openStore(':memory:', [repository]);
  const visitor = newVisitorId();
  store.add(visitor, 'acme', 'app');
  const server = createApp({ store, visitors: store, gitRoot: fixture.root, clientRoot: client.directory, graph: store.graph });
  await server.listen({ host: '127.0.0.1', port: 0 });
  t.after(async () => { await server.close(); store.close(); });
  const url = 'http://127.0.0.1:' + (server.server.address() as AddressInfo).port;
  const context = await browser.newContext({ viewport: { width: 1366, height: 768 }, reducedMotion: 'reduce' });
  await context.addCookies([{ name: visitorCookieName, value: visitor, url }]);
  await context.addInitScript(() => {
    const opened: { url: string; target?: string; features?: string }[] = [];
    Object.defineProperty(window, '__sourceOpenCalls', { value: opened });
    Object.defineProperty(window, 'open', { configurable: true, value: (source?: string | URL, target?: string, features?: string) => {
      opened.push({ url: String(source), target, features });
      return null;
    } });
  });
  const page = await context.newPage();
  page.setDefaultTimeout(30_000);
  try {
    ok(fixture.commits[0] !== fixture.commits[2] && fixture.commits[2] !== fixture.commits[3]);
    const response = await context.request.get(url + '/api/repositories/acme/app/merges/7/inventory');
    strictEqual(response.ok(), true);
    const inventory = await response.json() as { state: string; comparison: { before: string; landed: string }; files: unknown[] };
    strictEqual(inventory.state, 'available');
    deepStrictEqual(inventory.comparison, { before: fixture.commits[0], landed: fixture.commits[2] });
    deepStrictEqual(inventory.files, []);
    await page.goto(url + '/r/acme/app/pull/7/diff');
    const report = page.getByRole('region', { name: 'Report dock' });
    await report.getByRole('tab', { name: 'Diff', selected: true }).waitFor();
    await report.getByText('The pinned revisions have identical trees.', { exact: true }).waitFor();
    const explorer = page.getByRole('complementary', { name: 'Repository navigation' });
    await explorer.getByRole('tab', { name: 'Explorer', exact: true }).click();
    const identical = explorer.getByText('The pinned revisions have identical trees.', { exact: true });
    await identical.waitFor();
    const changedMode = explorer.getByRole('button', { name: 'Changed files', exact: true });
    const allMode = explorer.getByRole('button', { name: 'All files', exact: true });
    strictEqual(await changedMode.getAttribute('aria-pressed'), 'true');
    await explorer.getByRole('button', { name: 'Back to repository', exact: true }).waitFor();
    await allMode.press('Enter');
    await identical.waitFor({ state: 'hidden' });
    const tree = explorer.locator('.explorer-viewport');
    await tree.getByRole('button', { name: 'src', exact: true }).click();
    const source = tree.getByRole('button', { name: 'Open source for src/stable.ts on GitHub (new tab)', exact: true });
    await source.press('Enter');
    const opened = await page.evaluate(() => Reflect.get(window, '__sourceOpenCalls') as
      { url: string; target?: string; features?: string }[]);
    deepStrictEqual(opened, [{ url: 'https://github.com/acme/app/blob/' + fixture.commits[2] + '/src/stable.ts', target: '_blank', features: 'noopener,noreferrer' }]);
    strictEqual(new URL(page.url()).pathname, '/r/acme/app/pull/7/diff');
    await report.getByRole('tab', { name: 'Diff', selected: true }).waitFor();
    await changedMode.click();
    await identical.waitFor();
    strictEqual(await tree.count(), 0);
    strictEqual(new URL(page.url()).pathname, '/r/acme/app/pull/7/diff');
  } finally {
    await context.close();
  }
});
