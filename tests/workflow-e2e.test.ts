// Browser check of the whole workflow against the public Rocket.Chat #40991 fixture. Populate it with `npm run fixture:fetch`.
import { deepStrictEqual, ok, strictEqual } from 'node:assert/strict';
import { mkdirSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join, resolve } from 'node:path';
import { after, before, test } from 'node:test';
import { horizontalScroll, lowContrastText, overlappingControls } from './support/page-checks.ts';
import { buildClient, startWorkflowApp, type WorkflowApp } from './support/workflow-app.ts';

// The browser driver is a development tool that is not part of the package dependencies.
const { chromium } = createRequire(import.meta.url)('playwright-core');

const gitRoot = resolve(process.env.REPO_MASTER_GIT_ROOT ?? '.cache/git');
const shots = process.env.REPO_MASTER_SCREENSHOTS;
const repositoryUrl = '/?repository=RocketChat%2FRocket.Chat';
const hash = /\b[0-9a-f]{8,40}\b/;
const placeholders = /lorem|undefined|\bnull\b|NaN|\[object|TODO|placeholder/i;

let app: WorkflowApp;
let removeClient: () => void;
let browser: any;
before(async () => {
  const client = buildClient();
  removeClient = client.remove;
  app = await startWorkflowApp(client.directory, gitRoot);
  browser = await chromium.launch();
});
after(async () => {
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

    await page.getByRole('button', { name: 'Open demo repository' }).click();
    const navigation = page.getByRole('complementary', { name: 'Repository navigation' });
    await navigation.getByRole('button', { name: 'apps', exact: true }).waitFor();
    await page.getByText('The whole repository.').waitFor();
    ok(await page.getByRole('button', { name: /^apps, folder, \d+ files$/ }).isVisible(), 'the map lists top-level folders');
    await check('repository opened');

    await navigation.getByRole('button', { name: 'apps', exact: true }).click();
    await navigation.getByRole('button', { name: 'meteor', exact: true }).waitFor();
    strictEqual(await navigation.getByRole('button', { name: 'apps', exact: true }).getAttribute('aria-expanded'), 'true');
    await check('folder expanded');

    await page.getByRole('button', { name: /^apps, folder/ }).click();
    await page.waitForFunction(() => document.body.innerText.includes('meteor'));
    await check('folder opened in the map');

    await page.getByRole('tab', { name: 'Merged PRs' }).click();
    await page.getByPlaceholder('PR number, title or author').fill('40991');
    const row = page.getByRole('button', { name: /#40991/ });
    await row.waitFor();
    await page.getByRole('button', { name: /#43647/ }).waitFor({ state: 'detached' });
    await check('merged PRs searched');

    await row.click();
    await page.locator('.graph-file').first().waitFor();
    deepStrictEqual(
      (await page.$$eval('.graph-file', (nodes: any[]) => nodes.map((node) => `${node.dataset.status} ${node.dataset.path}`))).sort(),
      ['A .changeset/short-mice-cover.md', 'M apps/meteor/client/views/room/hooks/useOpenRoom.ts', 'M apps/meteor/client/views/room/providers/RoomProvider.tsx'],
    );
    const dock = page.getByRole('region', { name: 'Report dock' });
    await dock.waitFor();
    await page.locator('.graph-canvas[data-camera="framed"]').waitFor();
    const framed = await page.locator('.graph-canvas').evaluate((canvas: HTMLElement) => {
      const box = canvas.getBoundingClientRect();
      return [...canvas.querySelectorAll('.graph-file')].every((node) => {
        const at = node.getBoundingClientRect();
        return at.bottom > box.top && at.top < box.bottom;
      });
    });
    ok(framed, 'the camera keeps every changed file in view');
    await check('merge selected');

    await navigation.getByRole('tab', { name: 'Explorer' }).click();
    const files = navigation.getByRole('list', { name: /Landed files in PR #40991/ });
    await navigation.getByRole('button', { name: 'RoomProvider.tsx' }).click();
    strictEqual(await navigation.getByRole('button', { name: 'RoomProvider.tsx' }).getAttribute('aria-pressed'), 'true');
    ok(await files.isVisible());
    strictEqual(await page.locator('.graph-file.is-selected').getAttribute('data-path'), 'apps/meteor/client/views/room/providers/RoomProvider.tsx');
    await check('file focused');

    const dimension = page.getByRole('group', { name: 'Map dimension' });
    await dimension.getByRole('button', { name: '3D' }).click();
    await page.locator('.graph-canvas.graph-3d').waitFor();
    await check('3D map');
    await dimension.getByRole('button', { name: '2D' }).click();
    await page.locator('.graph-canvas.graph-2d').waitFor();
    await check('2D map');

    await page.getByRole('button', { name: 'Filters' }).click();
    await page.getByRole('checkbox', { name: /^Added/ }).uncheck();
    await page.locator('.graph-file[data-status="A"]').waitFor({ state: 'detached' });
    await check('filters open');
    await page.getByRole('checkbox', { name: /^Added/ }).check();
    await page.locator('.graph-file[data-status="A"]').waitFor();
    await page.getByRole('button', { name: 'Filters' }).click();
    await page.getByRole('button', { name: 'Legend' }).click();
    await page.getByRole('list', { name: 'Highlighted statuses' }).waitFor({ state: 'detached' });
    await page.getByRole('button', { name: 'Legend' }).click();
    await page.getByRole('list', { name: 'Highlighted statuses' }).waitFor();
    await check('legend toggled');

    await page.getByRole('tab', { name: 'Repository', exact: true }).click();
    await page.getByText('Select a merged PR in the Merged PRs tab').first().waitFor({ state: 'detached' }).catch(() => undefined);
    await check('repository map with the merge');
    await page.getByRole('tab', { name: 'Changed files' }).click();
    await page.locator('.graph-file').first().waitFor();
    await page.getByRole('list', { name: 'Highlighted statuses' }).waitFor();
    await check('changed files map and legend');

    await dock.getByRole('tab', { name: 'Overview' }).click();
    await dock.getByText(/Coverage:/).waitFor();
    await check('overview');
    await dock.getByRole('tab', { name: 'Impact' }).click();
    await dock.getByText(/possible effects/).waitFor();
    await check('impact');
    await dock.getByRole('tab', { name: 'Diff' }).click();
    await dock.getByRole('button', { name: /useOpenRoom\.ts/ }).click();
    await dock.getByRole('region', { name: /./ }).first().waitFor().catch(() => undefined);
    await page.locator('.hunks .line').first().waitFor();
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

    const separator = page.getByRole('separator', { name: 'Resize report' });
    const before = Number(await separator.getAttribute('aria-valuenow'));
    await separator.focus();
    await page.keyboard.press('ArrowUp');
    ok(Number(await separator.getAttribute('aria-valuenow')) > before, 'the dock grows');
    await check('dock resized');
    await page.getByRole('button', { name: 'Collapse report' }).click();
    await page.getByRole('button', { name: 'Expand report' }).waitFor();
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
    ok((await citations.count()) > 0, 'the answer cites source lines');
    ok((await answer.innerText()).includes('useOpenRoom'));
    await check('code question answered');

    await citations.first().click();
    await page.getByRole('region', { name: 'Cited source' }).locator('.line').first().waitFor();
    await check('citation opened');

    await page.keyboard.press('Escape');
    await page.getByText('Select a merged PR in the Merged PRs tab').first().waitFor();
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
    await first.page.getByRole('button', { name: 'Open demo repository' }).click();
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
      await page.getByRole('button', { name: 'Open demo repository' }).click();
      await page.getByRole('combobox', { name: 'Repository' }).waitFor();
      await check('repository');
      await page.goto(app.url + repositoryUrl + '&merge=40991');
      await page.locator('.graph-file').first().waitFor();
      await check('merge selected');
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
    await page.getByRole('button', { name: 'Open demo repository' }).click();
    await page.getByRole('combobox', { name: 'Repository' }).waitFor();
    await check('repository');
  } finally {
    await context.close();
  }
});
