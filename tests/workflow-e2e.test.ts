// Browser check of the whole workflow against the public Rocket.Chat #40991 fixture. Populate it with `npm run fixture:fetch`.
import { fixtureGitRoot } from './support/repository-fixtures.ts';
import { deepStrictEqual, ok, strictEqual } from 'node:assert/strict';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { chromium, type Page, type Route } from 'playwright-core';
import { horizontalScroll, lowContrastText, overlappingControls } from './support/page-checks.ts';
import { buildClient, startWorkflowApp, type WorkflowApp } from './support/workflow-app.ts';

const gitRoot = fixtureGitRoot;
const shots = process.env.REPO_MASTER_SCREENSHOTS;
const submitRepository = async (page: Page) => {
  await page.getByLabel('Public GitHub URL').fill('https://github.com/RocketChat/Rocket.Chat');
  await page.getByRole('button', { name: 'Open repository', exact: true }).click();
};
const repositoryUrl = '/?repository=RocketChat%2FRocket.Chat';
const hash = /\b[0-9a-f]{8,40}\b/;
const placeholders = /lorem|undefined|\bnull\b|NaN|\[object|TODO|placeholder/i;

/** Number of drawn nodes of one kind. */
const nodeCount = (page: Page, kind: string) => page.locator(`.scene-node[data-node="${kind}"]`).count();

let app: WorkflowApp;
let removeClient: () => void;
let browser: any;
const hostedKey = process.env.SIE_API_KEY;
before(async () => {
  delete process.env.SIE_API_KEY;
  const client = buildClient();
  removeClient = client.remove;
  app = await startWorkflowApp(client.directory, gitRoot);
  browser = await chromium.launch();
});
after(async () => {
  if (hostedKey !== undefined) process.env.SIE_API_KEY = hostedKey;
  await browser?.close();
  await app?.close();
  removeClient?.();
});

/** A visitor's browser window that records console errors and checks the screen after every step. */
async function visitor(viewport = { width: 1440, height: 900 }, options: Record<string, unknown> = {}) {
  const context = await browser.newContext({ viewport, ...options });
  const page = await context.newPage();
  const errors: string[] = [];
  page.on('console', (message: any) => message.type() === 'error' && errors.push(message.text()));
  page.on('pageerror', (error: Error) => errors.push(String(error)));
  let count = 0;
  const check = async (step: string, { contrast = true } = {}) => {
    const problems = [
      ...errors.splice(0).map((error) => `console error: ${error}`),
      ...(await horizontalScroll(page)),
      ...(await overlappingControls(page)),
      ...(contrast ? await lowContrastText(page) : []),
    ];
    // Source code and file names may contain any word, so only the interface text is checked for placeholders.
    const text: string = await page.evaluate(() => {
      const copy = document.body.cloneNode(true) as HTMLElement;
      copy.querySelectorAll('code, .hunk, .line-text, .chat-question').forEach((node) => node.remove());
      document.body.append(copy);
      const visible = copy.innerText;
      copy.remove();
      return visible;
    });
    if (hash.test(text)) problems.push(`raw hash on screen: ${hash.exec(text)![0]}`);
    if (placeholders.test(text)) problems.push(`placeholder text on screen: ${placeholders.exec(text)![0]}`);
    if (shots) {
      mkdirSync(shots, { recursive: true });
      await page.screenshot({ path: join(shots, `${String(++count).padStart(2, '0')}-${viewport.width}-${step.replace(/\W+/g, '-')}.png`) });
    }
    deepStrictEqual(problems, [], `${step} at ${viewport.width}px`);
  };
  return { context, page, check };
}

test('a visitor can follow the whole workflow in the browser', async () => {
  const { context, page, check } = await visitor();
  try {
    await page.goto(app.url);
    await page.getByRole('heading', { name: 'Open a repository' }).waitFor();
    await check('start page');

    await page.getByLabel('Public GitHub URL').fill('not a url');
    await page.getByRole('button', { name: 'Open repository' }).click();
    await page.getByRole('alert').filter({ hasText: 'Enter a repository as owner/name' }).waitFor();
    strictEqual(await page.getByLabel('Public GitHub URL').getAttribute('aria-invalid'), 'true');
    await check('bad address');

    await submitRepository(page);
    const navigation = page.getByRole('complementary', { name: 'Repository navigation' });
    await navigation.getByRole('button', { name: 'apps', exact: true }).waitFor();
    const map = page.locator('.map-card[data-ready="true"]');
    await map.waitFor();
    ok(Number(await map.getAttribute('data-nodes')) > 0, 'the map draws the repository');
    ok((await nodeCount(page, 'package')) > 0, 'the map draws packages');
    strictEqual(await map.getAttribute('data-highlight'), 'false');
    const chips = page.locator('.canvas-chips');
    await chips.locator('.chip-mono').getByText(/^develop @ [0-9a-f]{7}$/).waitFor();
    const status = page.locator('.canvas-status [role="status"]');
    await status.getByText(/^\d+ packages? shown.* · Expand a package to see its files$/).waitFor();
    await check('repository opened');

    // One toolbar row: Filters, Legend, 2D, 3D.
    const toolbar = page.getByRole('toolbar', { name: 'Map controls' });
    deepStrictEqual(await toolbar.getByRole('button').allInnerTexts(), ['Filters', 'Legend', '2D', '3D']);
    await toolbar.getByRole('button', { name: 'Filters', exact: true }).click();
    const filters = page.getByRole('dialog', { name: 'Graph filters' });
    await filters.waitFor();
    strictEqual(await filters.getByRole('button', { name: 'Edited', exact: true }).count(), 0, 'change filters need a selected PR');
    for (const name of ['Files', 'Functions', 'Imports']) {
      await filters.getByRole('button', { name, exact: true }).click();
      strictEqual(await filters.getByRole('button', { name, exact: true }).getAttribute('aria-pressed'), 'false');
    }
    await toolbar.getByRole('button', { name: 'Filters · Calls', exact: true }).waitFor();
    await check('graph filters');
    for (const name of ['Files', 'Functions', 'Imports']) await filters.getByRole('button', { name, exact: true }).click();
    await filters.getByRole('button', { name: 'Done' }).click();
    await filters.waitFor({ state: 'detached' });
    await toolbar.getByRole('button', { name: 'Filters', exact: true }).waitFor();

    await toolbar.getByRole('button', { name: 'Legend', exact: true }).click();
    const legendPopover = page.getByRole('dialog', { name: 'Graph legend' });
    const legendText = await legendPopover.innerText();
    for (const item of ['Package', 'File', 'Symbol', 'Package link', 'Directed dependency']) ok(legendText.includes(item), item);
    ok(!legendText.includes('Affected path'), 'change colours need a selected PR');
    await check('graph legend');
    await legendPopover.getByRole('button', { name: 'Close legend' }).click();
    await legendPopover.waitFor({ state: 'detached' });

    // Focusing a package with the keyboard expands it and shows the hop depth.
    const nodes = await map.getAttribute('data-nodes');
    const firstPackage = page.locator('.scene-node[data-node="package"]').first();
    const packagePath = (await firstPackage.getAttribute('data-path'))!;
    await firstPackage.focus();
    await page.keyboard.press('Enter');
    await page.locator(`.map-card[data-focus="${packagePath}"]`).waitFor();
    await status.getByText(/^Focused on .+ · \d+ neighboring packages?$/).waitFor();
    await page.locator('.scene-node[data-node="file"]').first().waitFor();
    await chips.getByRole('button', { name: '2 hops' }).click();
    const depth = page.getByRole('dialog', { name: 'Focus depth' });
    await depth.getByRole('button', { name: '4 hops' }).click();
    strictEqual(await depth.getByRole('button', { name: '4 hops' }).getAttribute('aria-pressed'), 'true');
    await chips.getByRole('button', { name: '4 hops' }).waitFor();
    await check('focus depth');
    await depth.getByRole('button', { name: 'Return to 2 hops' }).click();
    await chips.getByRole('button', { name: '2 hops' }).waitFor();
    await depth.getByRole('button', { name: 'Done' }).click();
    await depth.waitFor({ state: 'detached' });
    await check('package focused');

    // 2D and 3D draw the same nodes and keep the focus.
    const focusedNodes = await map.getAttribute('data-nodes');
    await toolbar.getByRole('button', { name: '2D' }).click();
    await page.locator('.map-card[data-view="2d"]').waitFor();
    strictEqual(await toolbar.getByRole('button', { name: '2D' }).getAttribute('aria-pressed'), 'true');
    await page.locator('.scene-grid').waitFor();
    strictEqual(await map.getAttribute('data-nodes'), focusedNodes, 'the 2D map has the same nodes');
    strictEqual(await map.getAttribute('data-focus'), packagePath, 'the focus survives the switch to 2D');
    await check('repository 2D');
    await toolbar.getByRole('button', { name: '3D' }).click();
    await page.locator('.map-card[data-view="3d"]').waitFor();
    strictEqual(await map.getAttribute('data-focus'), packagePath, 'the focus survives the switch to 3D');
    await page.locator('.canvas-status').getByRole('button', { name: 'Fit graph' }).click();
    await check('repository 3D again');
    ok((await page.getByRole('region', { name: 'Report dock' }).count()) === 0, 'the repository view has no dock');

    // Merges for the focus opens the Merged PRs list narrowed to it.
    await page.locator('.canvas-status').getByRole('button', { name: /^Merges for / }).click();
    strictEqual(await page.getByRole('tab', { name: 'Merged PRs' }).getAttribute('aria-selected'), 'true');
    await page.locator('.merge-focus').getByText('Merges touching').waitFor();
    await check('merges for the focus');
    await page.getByRole('button', { name: 'Show all merges' }).click();
    await page.locator('.merge-focus').waitFor({ state: 'detached' });
    await firstPackage.focus();
    await page.keyboard.press('Enter');
    await page.locator('.map-card[data-focus=""]').waitFor();
    await status.getByText(/packages? shown/).waitFor();
    strictEqual(await map.getAttribute('data-nodes'), nodes, 'unfocusing folds the package again');

    await page.getByRole('tab', { name: 'Merged PRs' }).click();
    await page.getByPlaceholder('PR number, title or author').fill('40991');
    const row = page.getByRole('button', { name: /#40991/ });
    await row.waitFor();
    await page.getByRole('button', { name: /#43647/ }).waitFor({ state: 'detached' });
    await check('merged PRs searched');

    await row.click();
    await page.locator('.map-card[data-ready="true"][data-highlight="true"]').waitFor();
    await chips.locator('.chip-mono').getByText(/^PR #40991 · [0-9a-f]{7}$/).waitFor();
    const colours = await page.getByRole('list', { name: 'Colours in use' }).innerText();
    ok(colours.includes('Edited') && colours.includes('Added') && colours.includes('Affected path'), 'the colour chips name the colours in use');
    ok(/^(Edited|Added|Deleted) · .+/.test((await page.locator('.scene-label-changed').first().textContent()) ?? ''), 'highlighted files carry a label');
    await check('merge highlighted');

    // Change-type filters narrow the map and the Diff together.
    const dock = page.getByRole('region', { name: 'Report dock' });
    await dock.waitFor();
    await toolbar.getByRole('button', { name: 'Filters', exact: true }).click();
    const changed = await nodeCount(page, 'changed');
    const added = await page.locator('.scene-node[data-node="changed"][data-status="A"]').count();
    ok(added > 0, 'the merge adds a file');
    await filters.getByRole('button', { name: 'Added', exact: true }).click();
    strictEqual(await filters.getByRole('button', { name: 'Added', exact: true }).getAttribute('aria-pressed'), 'false');
    strictEqual(await nodeCount(page, 'changed'), changed - added);
    ok((await toolbar.getByRole('button', { name: /^Filters · / }).count()) === 1, 'the button names the active filters');
    await dock.getByRole('tab', { name: 'Diff' }).click();
    await dock.locator('.diff-total').getByText(/^\d+ of \d+ changed files$/).waitFor();
    await check('change filter');
    await filters.getByRole('button', { name: 'Added', exact: true }).click();
    strictEqual(await nodeCount(page, 'changed'), changed);
    await page.keyboard.press('Escape');
    await filters.waitFor({ state: 'detached' });
    strictEqual(new URL(page.url()).searchParams.get('merge'), '40991', 'closing the filters keeps the merge');
    await toolbar.getByRole('button', { name: 'Legend', exact: true }).click();
    const prLegend = await legendPopover.innerText();
    ok(prLegend.includes('Affected path') && prLegend.includes('Added'), 'the legend lists the change colours');
    await page.keyboard.press('Escape');
    await legendPopover.waitFor({ state: 'detached' });
    strictEqual(await map.getAttribute('data-highlight'), 'true');
    await check('merge selected');

    await navigation.getByRole('tab', { name: 'Explorer' }).click();
    const files = navigation.getByRole('list', { name: /Landed files in PR #40991/ });
    await navigation.getByRole('button', { name: 'RoomProvider.tsx' }).click();
    strictEqual(await navigation.getByRole('button', { name: 'RoomProvider.tsx' }).getAttribute('aria-pressed'), 'true');
    ok(await files.isVisible());
    const roomProvider = 'apps/meteor/client/views/room/providers/RoomProvider.tsx';
    await page.locator(`.scene-node[data-node="changed"][data-path="${roomProvider}"][aria-pressed="true"]`).waitFor();
    await dock.locator('.diff-tree li.is-selected').getByText('RoomProvider.tsx').waitFor();
    await check('file selected');

    const card = page.getByRole('region', { name: 'Selected file' });
    ok((await card.innerText()).includes('RoomProvider.tsx'), 'the node card shows the selected file');
    await dock.getByRole('tab', { name: 'Overview' }).click();
    await card.getByRole('button', { name: 'Open diff' }).click();
    strictEqual(await dock.getByRole('tab', { name: 'Diff' }).getAttribute('aria-selected'), 'true');
    await dock.getByText('RoomProvider.tsx').first().waitFor();
    await check('node card opened the diff');

    // Leaving the PR: the explorer and the map return to the default branch head.
    await navigation.getByRole('heading', { name: /^PR #40991 landed revision @ [0-9a-f]{7}$/ }).waitFor();
    await page.getByRole('button', { name: 'Back to repository' }).first().click();
    await navigation.getByRole('heading', { name: /^develop @ [0-9a-f]{7}$/ }).waitFor();
    await page.locator('.map-card[data-ready="true"][data-highlight="false"]').waitFor();
    strictEqual(new URL(page.url()).searchParams.get('merge'), null);
    strictEqual(await page.getByRole('region', { name: 'Report dock' }).count(), 0, 'no dock in the repository view');
    strictEqual(await page.getByRole('button', { name: 'Back to repository' }).count(), 0);
    strictEqual(await map.getAttribute('data-nodes'), nodes, 'the map shows the whole repository again');
    await check('back to the repository');
    await page.getByRole('tab', { name: 'Merged PRs' }).click();
    await page.getByRole('button', { name: /#40991/ }).click();
    await page.locator('.map-card[data-ready="true"][data-highlight="true"]').waitFor();
    await page.getByRole('region', { name: 'Report dock' }).waitFor();
    await navigation.getByRole('tab', { name: 'Explorer' }).click();
    await navigation.getByRole('button', { name: 'Back to repository' }).click();
    await page.locator('.map-card[data-highlight="false"]').waitFor();
    // Extra changed files give the diff tree a long folder, a binary file and a patch with several hunks.
    const extraFolder = 'packages/sample-assets';
    const extraFiles = [...Array.from({ length: 7 }, (_, index) => `${extraFolder}/part-${index + 1}.ts`), `${extraFolder}/logo.png`];
    await page.route('**/merges/*/inventory', async (route: Route) => {
      const response = await route.fetch();
      const body = await response.json();
      if (body.state !== 'available') return route.fulfill({ response });
      const files = [...body.files, ...extraFiles.map((path) => ({ status: 'A', path }))];
      return route.fulfill({ response, json: { ...body, files } });
    });
    await page.route('**/merges/*/files?*', async (route: Route) => {
      const path = new URL(route.request().url()).searchParams.get('path') ?? '';
      if (path.endsWith('/logo.png')) return route.fulfill({ json: { state: 'binary', status: 'A', reason: 'Binary files have no text patch.' } });
      if (!path.startsWith(`${extraFolder}/`)) return route.fallback();
      const hunk = (start: number) => ({
        oldStart: start,
        oldLines: 1,
        newStart: start,
        newLines: 2,
        section: '',
        lines: [
          { kind: 'context', oldLine: start, newLine: start, text: `const kept${start} = ${start};` },
          { kind: 'add', oldLine: null, newLine: start + 1, text: `const added${start} = ${start};` },
        ],
      });
      return route.fulfill({ json: { state: 'available', status: 'A', hunks: [hunk(1), hunk(20), hunk(40)] } });
    });
    await page.getByRole('tab', { name: 'Merged PRs' }).click();
    await page.getByRole('button', { name: /#40991/ }).click();
    await page.locator('.map-card[data-highlight="true"]').waitFor();
    await page.getByRole('region', { name: 'Report dock' }).waitFor();

    // The dock header names the PR and its short revisions.
    await dock.locator('.dock-header .chip-mono').getByText('#40991').waitFor();
    await dock.getByLabel('Before and landed revisions').getByText(/^[0-9a-f]{7} → [0-9a-f]{7}$/).waitFor();
    await dock.getByRole('tab', { name: 'Overview' }).click();
    await dock.getByText(/Coverage:/).waitFor();
    await dock.getByRole('list', { name: 'What changed' }).locator('.fact-card').first().waitFor();
    await check('overview');
    await dock.locator('.overview-counts').getByRole('button', { name: /changed files?$/ }).click();
    strictEqual(await dock.getByRole('tab', { name: 'Diff' }).getAttribute('aria-selected'), 'true');
    await dock.getByRole('tab', { name: 'Overview' }).click();
    await dock.locator('.overview-counts').getByRole('button', { name: /downstream effects?$/ }).click();
    strictEqual(await dock.getByRole('tab', { name: 'Impact' }).getAttribute('aria-selected'), 'true');
    await dock.getByText(/possible effects/).waitFor();
    const callPath = dock.getByRole('region', { name: 'Call path' });
    if (await callPath.count()) {
      ok((await callPath.locator('.call-box').count()) >= 2, 'the call path draws connected boxes');
      await callPath.locator('.call-source').waitFor();
    }
    const dependent = dock.locator('.impact-dependent-button').first();
    if (await dependent.count()) {
      await dependent.click();
      strictEqual(await dependent.getAttribute('aria-pressed'), 'true');
      await page.locator('.scene-node[data-node="affected"][aria-pressed="true"]').waitFor();
    }
    await check('impact');
    await dock.getByRole('tab', { name: 'Diff' }).click();
    await dock.getByRole('button', { name: /useOpenRoom\.ts/ }).click();
    await dock.getByRole('region', { name: /./ }).first().waitFor().catch(() => undefined);
    await page.locator('.hunks .line').first().waitFor();
    await page.locator('.scene-node[data-node="changed"][data-path$="useOpenRoom.ts"][aria-pressed="true"]').waitFor();
    await dock.getByLabel('Search changed files').fill('useOpenRoom');
    await dock.locator('.diff-total').getByText(/^1 of \d+ changed files$/).waitFor();
    await dock.getByLabel('Search changed files').fill('');
    const steps = page.getByRole('group', { name: 'Step through hunks' });
    await steps.getByText(/^Hunk 1 of \d+$/).waitFor();
    const hunks = await page.locator('.hunk').count();
    if (hunks > 1) {
      await steps.getByRole('button', { name: 'Next hunk' }).click();
      await steps.getByText(`Hunk 2 of ${hunks}`).waitFor();
      strictEqual(await page.locator('.hunk[aria-current="true"]').getAttribute('data-hunk'), '1');
      await steps.getByRole('button', { name: 'Previous hunk' }).click();
      await steps.getByText(`Hunk 1 of ${hunks}`).waitFor();
    } else {
      ok(await steps.getByRole('button', { name: 'Next hunk' }).isDisabled(), 'a single hunk cannot be stepped');
    }
    await check('diff hunks');

    // A folder with many files hides the rest behind "Show n more"; a binary file has no patch.
    await dock.getByLabel('Search changed files').fill(extraFolder);
    const folder = dock.getByRole('region', { name: extraFolder });
    await folder.getByRole('button', { name: 'Show 3 more' }).click();
    await folder.getByRole('button', { name: /^Show \d+ more$/ }).waitFor({ state: 'detached' });
    strictEqual(await folder.locator('li').count(), extraFiles.length, 'every file of the folder is listed');
    await folder.locator('li[data-path$="/logo.png"]').getByText('Patch unavailable').waitFor();
    await folder.getByRole('button', { name: /logo\.png/ }).click();
    await dock.locator('.unavailable').getByText('Patch is binary').waitFor();
    await check('binary patch unavailable');

    // A patch with several hunks steps forward and back.
    await folder.getByRole('button', { name: /part-1\.ts/ }).click();
    await steps.getByText('Hunk 1 of 3').waitFor();
    await steps.getByRole('button', { name: 'Next hunk' }).click();
    await steps.getByText('Hunk 2 of 3').waitFor();
    strictEqual(await page.locator('.hunk[aria-current="true"]').getAttribute('data-hunk'), '1');
    await steps.getByRole('button', { name: 'Next hunk' }).click();
    await steps.getByText('Hunk 3 of 3').waitFor();
    ok(await steps.getByRole('button', { name: 'Next hunk' }).isDisabled(), 'the last hunk cannot step forward');
    await steps.getByRole('button', { name: 'Previous hunk' }).click();
    await steps.getByText('Hunk 2 of 3').waitFor();
    await check('multi-hunk patch');
    await dock.getByLabel('Search changed files').fill('');
    await dock.getByRole('button', { name: /useOpenRoom\.ts/ }).click();

    const separator = page.getByRole('separator', { name: 'Resize report' });
    const before = Number(await separator.getAttribute('aria-valuenow'));
    await separator.focus();
    await page.keyboard.press('ArrowUp');
    ok(Number(await separator.getAttribute('aria-valuenow')) > before, 'the dock grows');
    await check('dock resized');
    await page.getByRole('button', { name: 'Collapse report' }).click();
    await page.getByRole('button', { name: 'Expand report' }).waitFor();
    strictEqual(await dock.getByRole('tab').count(), 0, 'the collapsed dock is one row');
    await dock.locator('.dock-header .chip-mono').getByText('#40991').waitFor();
    await check('dock collapsed');
    await page.getByRole('button', { name: 'Expand report' }).click();
    await page.getByRole('button', { name: 'Collapse report' }).waitFor();

    const input = page.getByPlaceholder('Ask a question about the code');
    await input.fill('hi');
    await input.press('Enter');
    const reply = page.locator('.chat-answer').first();
    await reply.waitFor();
    ok((await reply.innerText()).length < 200, 'a greeting gets a short reply');
    strictEqual(await reply.locator('.citation').count(), 0);
    await check('greeting answered');

    await input.fill('Does this apply to embedded rooms too, and what happens while the room data loads?');
    await input.press('Enter');
    const answer = page.locator('.chat-answer').nth(1);
    await answer.waitFor();
    const citations = answer.locator('.citation');
    await citations.first().waitFor();
    ok((await citations.count()) > 0, 'the answer cites source lines');
    ok((await answer.innerText()).includes('useOpenRoom'));
    await check('code question answered');

    await citations.first().click();
    await page.getByRole('region', { name: 'Cited source' }).locator('.line').first().waitFor();
    await check('citation opened');

    await page.keyboard.press('Escape');
    await page.locator('.map-card[data-ready="true"][data-highlight="false"]').waitFor();
    await dock.waitFor({ state: 'detached' });
    strictEqual(new URL(page.url()).searchParams.get('merge'), null);
    await check('back to the repository view');

    const picker = page.getByRole('combobox', { name: 'Repository' });
    strictEqual(await picker.inputValue(), 'RocketChat/Rocket.Chat');
    await picker.selectOption({ label: 'Add repository…' });
    await page.getByRole('heading', { name: 'Open a repository' }).waitFor();
    await page.getByRole('heading', { name: 'Your repositories' }).waitFor();
    await check('start page again');
  } finally {
    await context.close();
  }
});

test('each visitor sees only their own repositories', async () => {
  const first = await visitor();
  const second = await visitor();
  try {
    await first.page.goto(app.url);
    await submitRepository(first.page);
    await first.page.getByRole('combobox', { name: 'Repository' }).waitFor();
    await first.page.getByPlaceholder('Ask a question about the code').fill('hi');
    await first.page.getByPlaceholder('Ask a question about the code').press('Enter');
    await first.page.locator('.chat-answer').first().waitFor();

    await second.page.goto(app.url + repositoryUrl);
    await second.page.getByRole('heading', { name: 'Open a repository' }).waitFor();
    await second.page.getByText('Repositories you open appear here.').waitFor();
    strictEqual(await second.page.getByRole('combobox').count(), 0);
    await second.check('second visitor start page');

    const listed = async (visitorPage: any) =>
      (await visitorPage.evaluate(() => fetch('/api/repositories').then((reply) => reply.json()))).repositories.map((item: { id: string }) => item.id);
    deepStrictEqual(await listed(first.page), ['RocketChat/Rocket.Chat']);
    deepStrictEqual(await listed(second.page), []);

    await second.page.goto(app.url + repositoryUrl + '&merge=40991');
    await second.page.getByRole('heading', { name: 'Open a repository' }).waitFor();
    strictEqual(await second.page.locator('.chat-answer').count(), 0, 'chat history is not shared');
    await first.check('first visitor keeps the repository');
  } finally {
    await first.context.close();
    await second.context.close();
  }
});

for (const viewport of [
  { width: 1024, height: 768 },
  { width: 390, height: 844 },
]) {
  test(`the workspace fits a ${viewport.width}px window`, async () => {
    const { context, page, check } = await visitor(viewport);
    try {
      await page.goto(app.url);
      await check('start page');
      await submitRepository(page);
      await page.getByRole('combobox', { name: 'Repository' }).waitFor();
      await check('repository');
      await page.goto(app.url + repositoryUrl + '&merge=40991');
      await page.locator('.map-card[data-ready="true"][data-highlight="true"]').waitFor();
      await check('merge selected');
      const toolbar = page.getByRole('toolbar', { name: 'Map controls' });
      await toolbar.getByRole('button', { name: 'Legend', exact: true }).click();
      const legend = page.getByRole('dialog', { name: 'Graph legend' });
      await legend.waitFor();
      await check('legend opened');
      await page.keyboard.press('Escape');
      await legend.waitFor({ state: 'detached' });
      strictEqual(new URL(page.url()).searchParams.get('merge'), '40991', 'closing the legend keeps the merge');
      await toolbar.getByRole('button', { name: 'Filters', exact: true }).click();
      await page.getByRole('dialog', { name: 'Graph filters' }).waitFor();
      await check('filters opened');
      await page.getByRole('dialog', { name: 'Graph filters' }).getByRole('button', { name: 'Done' }).click();
      await page.keyboard.press('Escape');
      await page.locator('.map-card[data-highlight="false"]').waitFor();
      strictEqual(await page.getByRole('region', { name: 'Report dock' }).count(), 0, 'no dock in the repository view');
      await toolbar.getByRole('button', { name: '2D' }).click();
      await page.locator('.map-card[data-view="2d"]').waitFor();
      await check('repository 2D');
    } finally {
      await context.close();
    }
  });
}

test('dark theme and reduced motion keep the start page readable', async () => {
  const { context, page, check } = await visitor({ width: 1440, height: 900 }, { reducedMotion: 'reduce', colorScheme: 'dark' });
  try {
    await page.goto(app.url);
    await page.getByRole('button', { name: /Switch to (dark|light) theme/ }).waitFor();
    await check('start page');
    await submitRepository(page);
    await page.getByRole('combobox', { name: 'Repository' }).waitFor();
    await check('repository');
  } finally {
    await context.close();
  }
});
