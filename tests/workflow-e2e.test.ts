// Browser check of the whole workflow against the public Rocket.Chat #40991 fixture. Populate it with `npm run fixture:fetch`.
import { fixtureCatalog, fixtureGitRoot } from './support/repository-fixtures.ts';
import { deepStrictEqual, ok, strictEqual } from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { chromium, type Page } from 'playwright-core';
import { horizontalScroll, lowContrastText, overlappingControls } from './support/page-checks.ts';
import { waitForReportHeight } from './support/report-dock.ts';
import { buildClient, startWorkflowApp, type WorkflowApp } from './support/workflow-app.ts';

const gitRoot = fixtureGitRoot;
const shots = process.env.REPO_MASTER_SCREENSHOTS;
const submitRepository = async (page: Page) => {
  await page.getByLabel('Public GitHub URL').fill('https://github.com/RocketChat/Rocket.Chat');
  await page.getByRole('button', { name: 'Open repository', exact: true }).click();
};
const entryHeading = 'Understand a GitHub repository or the impact of a merged pull request.';
const repositoryUrl = '/r/RocketChat/Rocket.Chat';
const pullRequestUrl = `${repositoryUrl}/pull/40991`;
const hash = /\b[0-9a-f]{8,40}\b/;
// Verified in both map dimensions against the pinned Rocket.Chat tree: this is
// a tracked patch filename, not an internal revision printed by Repo Master.
const patchPath = '.yarn/patches/@react-aria-i18n-npm-3.12.5-435edff786.patch';
const placeholders = /lorem|undefined|\bnull\b|NaN|\[object|TODO|placeholder/i;

/** Moves over the map until a node is under the cursor; returns that point. */
async function findFileNode(page: any, previous?: { x: number; y: number }) {
  const box = await page.locator('.map3d canvas').boundingBox();
  // Start where files are framed, not at the far edge of an empty canvas.
  const points: { x: number; y: number }[] = [];
  const middle = { x: box.x + box.width / 2, y: box.y + box.height / 2 };
  const distance = (p: typeof middle) => (p.x-middle.x)**2 + (p.y-middle.y)**2;
  for (let y = box.y + 30; y < box.y + box.height - 10; y += 12) {
    for (let x = box.x + 20; x < box.x + box.width - 10; x += 12) points.push({ x, y });
  }
  points.sort((a,b) => distance(a)-distance(b));
  if (previous) points.unshift(previous);
  for (const { x, y } of points) {
    await page.mouse.move(x, y);
    // Picking itself and its demand-rendered annotation use animation
    // frames. A fixed delay can read the preceding grid point on a slow GPU.
    await page.evaluate(() => new Promise<void>(resolve =>
      requestAnimationFrame(() => requestAnimationFrame(() => requestAnimationFrame(() => resolve())))));
    const hit = await page.locator('.map3d-hover').evaluate((el: HTMLElement, point: { x: number; y: number }) =>
      !el.hidden && el.dataset.kind === 'file' &&
      document.elementFromPoint(point.x, point.y)?.tagName === 'CANVAS' &&
      Math.hypot(Number(el.dataset.nodeX) - point.x, Number(el.dataset.nodeY) - point.y) < 14, { x, y });
    if (hit) return { x, y };
  }
  throw new Error('no node found under the cursor');
}

const frameCount = (page: any): Promise<number> => page.locator('.map3d canvas').evaluate((canvas: HTMLElement) => Number(canvas.dataset.frames ?? 0));

/** Waits until the map stops drawing, so the camera and the nodes are at rest. */
async function settle(page: any) {
  let last = await frameCount(page);
  for (let attempt = 0; attempt < 120; attempt += 1) {
    await page.waitForTimeout(700);
    const now = await frameCount(page);
    if (now === last) return;
    last = now;
  }
  throw new Error('the map kept drawing');
}

let app: WorkflowApp;
let removeClient: () => void;
let browser: any;
let hashNamedFiles: string[];
/** Ground label exceptions in the real pinned Git trees, never in rendered data alone. */
function pinnedHashNamedFiles() {
  const repository = fixtureCatalog.find(repo => repo.owner === 'RocketChat' && repo.name === 'Rocket.Chat')!;
  const path = join(gitRoot, repository.owner, repository.name + '.git');
  const revisions = new Set(repository.merges.flatMap(merge => [merge.before, merge.landed]));
  const found = new Set<string>();
  for (const revision of revisions) {
    const files = execFileSync('git', ['--git-dir', path, 'ls-tree', '-r', '-z', '--name-only', revision], {
      encoding: 'utf8', env: { ...process.env, GIT_NO_LAZY_FETCH: '1' }, maxBuffer: 8 * 1024 * 1024,
    });
    for (const file of files.split('\0')) {
      const name = file.slice(file.lastIndexOf('/') + 1);
      if (hash.test(name) && !/^[0-9a-f]{8,40}$/.test(name)) found.add(file);
    }
  }
  return [...found];
}
const hostedKey = process.env.SIE_API_KEY;
before(async () => {
  delete process.env.SIE_API_KEY;
  hashNamedFiles = pinnedHashNamedFiles();
  const client = await buildClient();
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

async function interfaceText(page: Page) {
  return page.evaluate(knownFiles => {
    // Source code may contain any word; do not mistake those tokens for UI text.
    const copy = document.body.cloneNode(true) as HTMLElement;
    copy.querySelectorAll('code, .hunk, .line-text, .chat-question').forEach(node => node.remove());
    document.body.append(copy);
    const text = copy.innerText;
    // A leaf map label may display a known Git filename with a fingerprint in
    // it. Any raw revision, even that same fingerprint elsewhere, must fail.
    const files = new Set(knownFiles);
    for (const label of copy.querySelectorAll<HTMLElement>('.map-refined-label[data-path]')) {
      const path = label.dataset.path!;
      if (files.has(path) && label.dataset.nodeId === `file:${path}`
          && !label.childElementCount && label.textContent === path.slice(path.lastIndexOf('/') + 1)) {
        label.textContent = '';
      }
    }
    const revisionText = copy.innerText;
    copy.remove();
    return { text, revisionText };
  }, hashNamedFiles);
}

test('the screen hash check accepts a pinned patch caption, not a raw revision', async () => {
  const context = await browser.newContext();
  try {
    const page = await context.newPage();
    ok(hashNamedFiles.includes(patchPath), 'the regression filename is in the pinned Git inventory');
    const filename = patchPath.split('/').pop()!;
    const fingerprint = '435edff786';
    await page.setContent(`<span class="map-refined-label" data-path="${patchPath}" data-node-id="file:${patchPath}">${filename}</span>`);
    const { text, revisionText } = await interfaceText(page);
    strictEqual(text, filename, 'the normal text guard still sees the filename');
    strictEqual(hash.test(revisionText), false, 'the exact tracked filename is not a revision leak');
    for (const markup of [
      `<p>${fingerprint}</p>`,
      `<span class="map-refined-label" data-path="${patchPath}" data-node-id="file:${patchPath}">${fingerprint}</span>`,
      `<span class="map-refined-label" data-path="unverified.patch" data-node-id="file:unverified.patch">${filename}</span>`,
      `<p>${filename}</p>`,
    ]) {
      await page.evaluate((html: string) => document.body.insertAdjacentHTML('beforeend', html), markup);
      strictEqual(hash.test((await interfaceText(page)).revisionText), true);
      await page.evaluate(() => document.body.lastElementChild?.remove());
    }
  } finally {
    await context.close();
  }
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
    const { text, revisionText } = await interfaceText(page);
    if (hash.test(revisionText)) problems.push(`raw hash on screen: ${hash.exec(revisionText)![0]}`);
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
    await page.getByRole('heading', { name: entryHeading, level: 1, exact: true }).waitFor();
    await check('start page');

    await page.getByLabel('Public GitHub URL').fill('not a url');
    await page.getByRole('button', { name: 'Open repository' }).click();
    await page.getByRole('alert').filter({ hasText: 'Enter a repository as owner/name' }).waitFor();
    strictEqual(await page.getByLabel('Public GitHub URL').getAttribute('aria-invalid'), 'true');
    await check('bad address');

    await submitRepository(page);
    const navigation = page.getByRole('complementary', { name: 'Repository navigation' });
    await navigation.getByRole('button', { name: 'apps', exact: true }).waitFor();
    const map = page.locator('.map3d[data-ready="true"]');
    await map.waitFor();
    ok(Number(await map.getAttribute('data-nodes')) > 0, 'the 3D map draws the repository');
    strictEqual(await map.getAttribute('data-highlight'), 'false');
    // The WebGL buffer is not kept between frames, so the drawn pixels are read from a screenshot.
    const shot: Buffer = await page.locator('.map3d canvas').screenshot();
    const colours = await page.evaluate(async (source: string) => {
      const image = new Image();
      image.src = source;
      await image.decode();
      const copy = document.createElement('canvas');
      copy.width = 64;
      copy.height = 64;
      const context = copy.getContext('2d')!;
      context.drawImage(image, 0, 0, 64, 64);
      const pixels = context.getImageData(0, 0, 64, 64).data;
      return new Set(Array.from({ length: pixels.length / 4 }, (_, index) => pixels.slice(index * 4, index * 4 + 3).join())).size;
    }, `data:image/png;base64,${shot.toString('base64')}`);
    ok(colours > 8, 'the 3D canvas is not blank');
    await check('repository opened');

    const display = page.getByRole('group', { name: 'Map display' });
    const setLayer = async (name: string) => {
      const trigger = display.getByRole('button', { name: 'Layers', exact: true });
      const btn = display.getByRole('button', { name, exact: true });
      if (await trigger.isVisible() && !(await btn.isVisible())) await trigger.click();
      await btn.click();
      const state = await btn.getAttribute('aria-pressed');
      if (await trigger.isVisible()) await trigger.click();
      return state;
    };
    for (const name of ['Labels', 'Clusters']) strictEqual(await setLayer(name), 'false');
    await page.locator('.map-refined-label').first().waitFor({ state: 'detached' });
    await setLayer('Edges');
    await page.locator('.map3d[data-edges="0"]').waitFor();
    await check('map toggles off');
    for (const name of ['Labels', 'Edges', 'Clusters']) await setLayer(name);
    ok(Number(await map.getAttribute('data-edges')) > 0, 'edges are drawn again');
    await page.locator('.map-refined-label:visible').first().waitFor();

    // The scene draws only on demand: once it settles, no further frames are drawn.
    await settle(page);
    const idleStart = await frameCount(page);
    await page.waitForTimeout(1200);
    strictEqual(await frameCount(page), idleStart, 'an idle map draws no frames');

    // Orbit with and without edges; the frame rates are printed for the record.
    ok(Number(await map.getAttribute('data-edges')) > 0);
    const canvasBox = await page.locator('.map3d canvas').boundingBox();
    const orbitRate = async () => {
      const startFrames = await frameCount(page);
      const started = performance.now();
      await page.mouse.move(canvasBox.x + 300, canvasBox.y + 300);
      await page.mouse.down();
      for (let step = 0; step < 20; step += 1) {
        await page.mouse.move(canvasBox.x + 300 + step * 6, canvasBox.y + 300 + Math.sin(step / 8) * 40);
        await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(resolve)));
      }
      await page.mouse.up();
      const rate = ((await frameCount(page)) - startFrames) / ((performance.now() - started) / 1000);
      await settle(page);
      return rate;
    };
    const withEdges = await orbitRate();
    await setLayer('Edges');
    await page.locator('.map3d[data-edges="0"]').waitFor();
    const withoutEdges = await orbitRate();
    await setLayer('Edges');
    console.log(`orbit frame rate: ${withEdges.toFixed(1)} fps with edges, ${withoutEdges.toFixed(1)} fps without`);
    // The rate depends on the machine's graphics, so the check only asks that orbiting with edges keeps drawing.
    ok(withEdges > 0 && withoutEdges > 0, 'the map draws while orbiting');
    await settle(page);

    // The hover label belongs to the node under the cursor: it sits beside the node and names it.
    const at = await findFileNode(page);
    const hover = page.locator('.map3d-hover');
    const nodePath = (await hover.getAttribute('data-node'))!;
    const name = await page.locator('.map3d-hover-name').innerText();
    strictEqual(name, nodePath.slice(nodePath.lastIndexOf('/') + 1));
    const nodeAt = { x: Number(await hover.getAttribute('data-node-x')), y: Number(await hover.getAttribute('data-node-y')) };
    ok(Math.hypot(nodeAt.x - at.x, nodeAt.y - at.y) < 14, 'the hovered node is under the cursor');
    const labelBox = await page.locator('.map3d-hover-name').boundingBox();
    const nearestX = Math.max(labelBox.x, Math.min(nodeAt.x, labelBox.x + labelBox.width));
    const nearestY = Math.max(labelBox.y, Math.min(nodeAt.y, labelBox.y + labelBox.height));
    ok(Math.hypot(nearestX - nodeAt.x, nearestY - nodeAt.y) < 60, 'the label sits next to its node');
    strictEqual(await page.locator('.map-hover-card:visible').count(), 1, 'only one pointer tooltip is shown; folder landmarks remain independent');
    strictEqual(await page.locator('.map3d canvas').evaluate((canvas: HTMLElement) => canvas.style.cursor), 'pointer');
    await page.mouse.move(canvasBox.x + 2, canvasBox.y + 2);
    await page.locator('.map3d-hover[hidden]').waitFor({ state: 'attached' });
    strictEqual(await page.locator('.map3d canvas').evaluate((canvas: HTMLElement) => canvas.style.cursor), '');

    // Clicking selects the hovered node; 2D and 3D show the same graph and keep the selection.
    const again = await findFileNode(page, at);
    const clicked = (await hover.getAttribute('data-node'))!;
    await page.mouse.click(again.x, again.y);
    await page.locator(`.map3d[data-focus="${clicked}"]`).waitFor();
    await page.getByRole('region', { name: 'Selected file' }).getByText(clicked).waitFor();
    const dimension = page.getByRole('group', { name: 'Map dimension' });
    const nodes = await map.getAttribute('data-nodes');
    await dimension.getByRole('button', { name: '2D' }).click();
    await page.locator('.map3d[data-mode="2d"]').waitFor();
    strictEqual(await map.getAttribute('data-nodes'), nodes, 'the 2D map has the same nodes');
    strictEqual(await map.getAttribute('data-focus'), clicked, 'the selection survives the switch to 2D');
    await check('repository 2D');
    await dimension.getByRole('button', { name: '3D' }).click();
    await page.locator('.map3d[data-mode="3d"]').waitFor();
    strictEqual(await map.getAttribute('data-focus'), clicked, 'the selection survives the switch to 3D');
    await check('repository 3D again');
    ok((await page.getByRole('region', { name: 'Report dock' }).count()) === 0, 'the repository view has no dock');
    await page.getByRole('button', { name: 'Close file details' }).click();
    await page.locator('.map3d[data-focus=""]').waitFor();
    await map.waitFor();

    await page.getByRole('tab', { name: 'Merged PRs' }).click();
    await page.getByPlaceholder('PR number, title or author').fill('40991');
    const row = page.getByRole('button', { name: /#40991/ });
    await row.waitFor();
    await page.getByRole('button', { name: /#43647/ }).waitFor({ state: 'detached' });
    await check('merged PRs searched');

    await row.click();
    await page.locator('.map3d[data-ready="true"][data-highlight="true"]').waitFor({ timeout: 90_000 });
    const details = page.getByRole('button', { name: 'Details for PR #40991' });
    if (await details.isVisible()) await details.click();
    const banner = page.getByRole('status', { name: 'Pull request summary' });
    ok((await banner.innerText()).includes('#40991'), 'the banner names the selected PR');
    if (await details.isVisible()) await details.click();
    await check('merge highlighted in 3D');

    await display.getByRole('button', { name: 'Filter' }).click();
    const filter = page.getByRole('group', { name: 'Filter the map' });
    const shown = Number(await map.getAttribute('data-visible-nodes'));
    await filter.getByRole('button', { name: 'Added', exact: true }).click();
    strictEqual(await filter.getByRole('button', { name: 'Added', exact: true }).getAttribute('aria-pressed'), 'false');
    await filter.getByText('1 hidden').waitFor();
    strictEqual(Number(await map.getAttribute('data-visible-nodes')), shown - 1);
    await check('3D filter');
    await filter.getByRole('button', { name: 'Reset' }).click();
    await filter.getByText('0 hidden').waitFor();
    strictEqual(Number(await map.getAttribute('data-visible-nodes')), shown);
    await page.keyboard.press('Escape');
    await filter.waitFor({ state: 'detached' });
    strictEqual(new URL(page.url()).pathname, pullRequestUrl, 'closing the filter keeps the PR Overview');

    const guide = page.getByRole('button', { name: /^Map guide:/ });
    strictEqual(await guide.getAttribute('aria-expanded'), 'false');
    await guide.click();
    const legend = await page.getByRole('list', { name: 'Colours' }).innerText();
    ok(legend.includes('Changed') && legend.includes('Added'), 'the legend lists the colours in view');
    ok(!legend.includes('Deleted'), 'the legend leaves out colours not in view');
    await page.getByRole('region', { name: 'Map coverage' }).waitFor();
    await page.keyboard.press('Escape');
    strictEqual(await guide.getAttribute('aria-expanded'), 'false');

    const dock = page.getByRole('region', { name: 'Report dock' });
    await dock.waitFor();
    strictEqual(await page.locator('.map3d').getAttribute('data-highlight'), 'true');
    await check('merge selected');

    await navigation.getByRole('tab', { name: 'Explorer' }).click();
    const files = navigation.getByRole('list', { name: /Landed files in PR #40991/ });
    await navigation.getByRole('button', { name: 'RoomProvider.tsx' }).click();
    strictEqual(await navigation.getByRole('button', { name: 'RoomProvider.tsx' }).getAttribute('aria-pressed'), 'true');
    ok(await files.isVisible());
    await page.locator('.map3d[data-focus="apps/meteor/client/views/room/providers/RoomProvider.tsx"]').waitFor();
    await check('file focused');

    const card = page.getByRole('region', { name: 'Selected file' });
    strictEqual(await card.count(), 0, 'choosing a file outside the canvas does not cover the map');
    await page.getByRole('button', { name: /Inspect selected file .*RoomProvider/ }).click();
    ok((await card.innerText()).includes('RoomProvider.tsx'), 'the node card shows the focused file');
    await check('node card');
    await card.getByRole('button', { name: 'Open diff' }).click();
    strictEqual(await dock.getByRole('tab', { name: 'Diff' }).getAttribute('aria-selected'), 'true');
    await dock.getByText('RoomProvider.tsx').first().waitFor();
    await check('node card opened the diff');

    // Leaving the PR returns to the recorded revision. This legacy fixture
    // records its upstream default, not a tracked branch or fetched head.
    await navigation.getByRole('heading', { name: /^PR #40991 landed revision @ [0-9a-f]{7}$/ }).waitFor();
    await page.getByRole('button', { name: 'Back to repository' }).first().click();
    const recorded = fixtureCatalog.find(repo => repo.owner === 'RocketChat' && repo.name === 'Rocket.Chat')!
      .merges.find(merge => merge.number === 40991)!.landed;
    const repositoryHeading = navigation.getByRole('heading', {
      name: `Default branch: develop; tracked branch not recorded; recorded revision ${recorded}`, exact: true,
    });
    await repositoryHeading.waitFor();
    strictEqual(await repositoryHeading.locator('.branch-name').innerText(), 'Default: develop');
    const recordedRevision = repositoryHeading.locator('.explorer-revision');
    strictEqual(await recordedRevision.innerText(), `Recorded ${recorded.slice(0, 7)}`);
    strictEqual(await recordedRevision.getAttribute('title'), recorded);
    await page.locator('.map3d[data-ready="true"][data-highlight="false"]').waitFor();
    strictEqual(new URL(page.url()).pathname, repositoryUrl);
    strictEqual(await page.getByRole('region', { name: 'Report dock' }).count(), 0, 'no dock in the repository view');
    strictEqual(await page.getByRole('button', { name: 'Back to repository' }).count(), 0);
    strictEqual(await map.getAttribute('data-nodes'), nodes, 'the map shows the whole repository again');
    await check('back to the repository');
    await page.getByRole('tab', { name: 'Merged PRs' }).click();
    await page.getByRole('button', { name: /#40991/ }).click();
    await page.locator('.map3d[data-ready="true"][data-highlight="true"]').waitFor({ timeout: 90_000 });
    await page.getByRole('region', { name: 'Report dock' }).waitFor();
    await navigation.getByRole('tab', { name: 'Explorer' }).click();
    await navigation.getByRole('button', { name: 'Back to repository' }).click();
    await page.locator('.map3d[data-highlight="false"]').waitFor();
    await page.getByRole('tab', { name: 'Merged PRs' }).click();
    await page.getByRole('button', { name: /#40991/ }).click();
    await page.locator('.map3d[data-highlight="true"]').waitFor();
    await page.getByRole('region', { name: 'Report dock' }).waitFor();

    await dock.getByRole('tab', { name: 'Overview' }).click();
    await dock.getByText(/Coverage:/).waitFor();
    await check('overview');
    await dock.getByRole('tab', { name: 'Impact' }).click();
    const breakdown = dock.getByRole('tabpanel', { name: 'Impact' }).locator('[data-report-row=affected]');
    await breakdown.getByRole('heading', { name: 'May be affected', exact: true }).waitFor();
    const directSymbols = breakdown.locator('[data-count=direct-symbols]');
    ok(Number(await directSymbols.innerText()) > 0, 'the indexed fixture has direct symbol-level dependents');
    await guide.click();
    const mapGuide = page.getByRole('region', { name: 'Map guide' });
    await mapGuide.getByText(/changed symbols? ·/).waitFor();
    ok(/\d+ other files? may be affected/.test(await mapGuide.innerText()), 'the guide counts other files with potential impact, not proven runtime effects');
    await guide.click();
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

    const diffTab = dock.getByRole('tab', { name: 'Diff', selected: true });
    await diffTab.focus();
    await page.keyboard.press('Home');
    await dock.getByRole('tab', { name: 'Overview', selected: true }).waitFor();
    await page.keyboard.press('End');
    await diffTab.waitFor();
    await page.locator('.hunks .line').first().waitFor();

    const separator = page.getByRole('separator', { name: 'Resize report' });
    const before = Math.round((await dock.boundingBox())!.height);
    await waitForReportHeight(page, before);
    await separator.press('ArrowUp');
    await waitForReportHeight(page, before + 24);
    await check('dock resized');
    await page.getByRole('button', { name: 'Collapse report' }).click();
    await page.getByRole('button', { name: 'Expand report' }).waitFor();
    await check('dock collapsed');
    await page.getByRole('button', { name: 'Expand report' }).click();
    await page.getByRole('button', { name: 'Collapse report' }).waitFor();

    await page.getByRole('button', { name: 'Close report' }).click();
    await dock.waitFor({ state: 'hidden' });
    ok(await map.isVisible(), 'closing the report leaves the selected PR map visible');
    await page.getByRole('button', { name: 'Show report' }).click();
    await diffTab.waitFor();
    await page.locator('.hunks .line').first().waitFor();

    const input = page.getByRole('textbox', { name: 'Ask about PR #40991', exact: true });
    await input.fill('hi');
    await input.press('Enter');
    const reply = page.locator('.chat-answer').first();
    await page.locator('.chat-answer[data-status="done"]').first().waitFor();
    ok((await reply.innerText()).length < 400, 'a greeting gets a short reply');
    strictEqual(await reply.locator('.citation').count(), 0);
    await check('greeting answered');

    const chatScope = page.getByRole('combobox', { name: 'Chat scope' });
    await chatScope.selectOption({ label: 'Repository' });
    strictEqual(await page.getByRole('list', { name: 'Conversation' }).locator('li').count(), 0, 'repository scope has its own conversation');
    await chatScope.selectOption({ label: 'PR #40991' });
    await page.locator('.chat-answer[data-status="done"]').first().waitFor();

    await input.fill('Does this apply to embedded rooms too, and what happens while the room data loads?');
    await input.press('Enter');
    const answer = page.locator('.chat-answer').nth(1);
    await page.locator('.chat-answer[data-status="done"]').nth(1).waitFor();
    const citations = answer.locator('.citation');
    ok((await citations.count()) > 0, 'the answer cites source lines');
    ok((await answer.innerText()).includes('useOpenRoom'));
    await check('code question answered');

    const changedCitation = answer.locator('.citation[title$="open in Diff"]').first();
    const cited = (await changedCitation.getAttribute('title'))?.split(':')[0];
    ok(cited, 'the source chip names its file');
    await changedCitation.click();
    await dock.getByRole('tab', { name: 'Diff', selected: true }).waitFor();
    await page.waitForURL((url: URL) => url.pathname === pullRequestUrl + '/diff' && url.searchParams.get('file') === cited);
    await check('citation opened');

    const retryAnswer = answer.getByRole('button', { name: 'Retry answer' });
    await retryAnswer.waitFor();
    await input.fill('hi');
    await input.press('Enter');
    await page.locator('.chat-answer[data-status="done"]').nth(2).waitFor();
    strictEqual(await retryAnswer.count(), 0, 'retrying an older answer cannot erase newer messages');
    // A citation or map hover owns Escape before the workspace shortcut.
    // Leave the citation and blur the input to exercise the latter explicitly.
    await input.hover();
    await input.blur();
    await page.locator('.map3d-hover[hidden]').waitFor({ state: 'attached' });
    ok(await page.evaluate(() => {
      const active = document.activeElement;
      return !(active instanceof HTMLElement && (active.isContentEditable || ['INPUT', 'TEXTAREA', 'SELECT'].includes(active.tagName)));
    }), 'the workspace Escape shortcut is not blocked by typing');

    await page.keyboard.press('Escape');
    await page.waitForURL(app.url + repositoryUrl);
    await page.locator('.map3d[data-ready="true"][data-highlight="false"]').waitFor();
    await banner.waitFor({ state: 'detached' });
    strictEqual(new URL(page.url()).pathname, repositoryUrl);
    await check('back to the repository view');

    const picker = page.getByRole('combobox', { name: 'Repository' });
    strictEqual(await picker.inputValue(), 'RocketChat/Rocket.Chat');
    await picker.selectOption({ label: 'Add repository…' });
    await page.getByRole('heading', { name: entryHeading, level: 1, exact: true }).waitFor();
    await page.getByRole('heading', { name: 'Previously opened', exact: true }).waitFor();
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
    await second.page.getByRole('heading', { name: entryHeading, level: 1, exact: true }).waitFor();
    await second.page.getByText('Repositories you open appear here.').waitFor();
    strictEqual(await second.page.getByRole('combobox').count(), 0);
    await second.check('second visitor start page');

    const listed = async (visitorPage: any) =>
      (await visitorPage.evaluate(() => fetch('/api/repositories').then((reply) => reply.json()))).repositories.map((item: { id: string }) => item.id);
    deepStrictEqual(await listed(first.page), ['RocketChat/Rocket.Chat']);
    deepStrictEqual(await listed(second.page), []);

    await second.page.goto(app.url + pullRequestUrl);
    await second.page.getByRole('heading', { name: entryHeading, level: 1, exact: true }).waitFor();
    strictEqual(await second.page.locator('.chat-answer').count(), 0, 'chat history is not shared');
    await first.check('first visitor keeps the repository');
  } finally {
    await first.context.close();
    await second.context.close();
  }
});

for (const viewport of [
  { width: 1366, height: 768 },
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
      await page.goto(app.url + pullRequestUrl);
      await page.locator('.map3d[data-ready="true"][data-highlight="true"]').waitFor({ timeout: 90_000 });
      const dock = page.getByRole('region', { name: 'Report dock' });
      await dock.getByRole('tab', { name: 'Overview', selected: true }).waitFor();
      const canvas = await page.locator('.map3d canvas').boundingBox();
      const panel = await dock.boundingBox();
      ok(canvas && panel, 'the map and report are both visible');
      ok(Math.min(panel.y, canvas.y + canvas.height) - canvas.y >= 80, 'a usable part of the map is visible above the report');
      ok(panel.height >= 120 && panel.y + panel.height <= viewport.height, 'the dock fits the viewport');
      await check('merge selected');
      const legendToggle = page.getByRole('button', { name: /^Map guide:/ });
      const colours = page.getByRole('list', { name: 'Colours' });
      ok(!(await colours.isVisible()), 'the guide does not cover the canvas by default');
      await legendToggle.click();
      strictEqual(await legendToggle.getAttribute('aria-expanded'), 'true');
      await colours.waitFor();
      await check('legend opened');
      await legendToggle.click();
      await colours.waitFor({ state: 'hidden' });
      await page.keyboard.press('Escape');
      await page.locator('.map3d[data-highlight="false"]').waitFor();
      strictEqual(await page.getByRole('region', { name: 'Report dock' }).count(), 0, 'no dock in the repository view');
      await page.getByRole('group', { name: 'Map dimension' }).getByRole('button', { name: '2D' }).click();
      await page.locator('.map3d[data-mode="2d"]').waitFor();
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

test('the entry page retains the chosen theme and opens the requested repository or PR by keyboard', async () => {
  const { context, page, check } = await visitor({ width: 375, height: 812 }, { reducedMotion: 'reduce', colorScheme: 'dark' });
  const posts: unknown[] = [];
  page.on('request', (request: import('playwright-core').Request) => {
    if (request.method() === 'POST' && new URL(request.url()).pathname === '/api/repositories') posts.push(request.postDataJSON());
  });
  try {
    await page.goto(app.url);
    const heading = page.getByRole('heading', { name: entryHeading, level: 1, exact: true });
    const input = page.getByRole('textbox', { name: /Public GitHub URL/ });
    const recent = page.getByRole('region', { name: 'Previously opened' });
    await heading.waitFor();
    await recent.getByText('Repositories you open appear here.').waitFor();
    const header = page.getByRole('banner');
    strictEqual(await header.getByRole('link', { name: /star.*github/i }).getAttribute('href'), 'https://github.com/AnsariTazeem/repo-master');
    strictEqual(await page.getByRole('link', { name: /superlinked/i }).getAttribute('href'), 'https://superlinked.com/');
    await check('dark entry');

    await input.fill('RocketChat/Rocket.Chat');
    await header.getByRole('button', { name: 'Switch to light theme' }).click();
    await page.locator('html[data-theme=light]').waitFor();
    strictEqual(await input.inputValue(), 'RocketChat/Rocket.Chat', 'switching themes keeps the typed repository');
    await page.reload();
    await header.getByRole('button', { name: 'Switch to dark theme' }).waitFor();
    strictEqual(await page.locator('html').getAttribute('data-theme'), 'light', 'explicit preference survives reload');
    await check('light entry');
    deepStrictEqual(posts, [], 'viewing the launcher and changing its theme must not import anything');

    await input.fill('not a url');
    await input.press('Enter');
    await page.getByRole('alert').filter({ hasText: 'Enter a repository' }).waitFor();
    strictEqual(await input.getAttribute('aria-invalid'), 'true');
    deepStrictEqual(posts, [], 'invalid input cannot submit a repository');

    const target = 'https://github.com/RocketChat/Rocket.Chat';
    await input.fill('RocketChat/Rocket.Chat');
    await page.getByRole('button', { name: 'Open repository', exact: true }).waitFor();
    await input.press('Enter');
    await page.waitForURL(app.url + repositoryUrl);
    deepStrictEqual(posts, [{ url: target }]);

    await page.goBack();
    await heading.waitFor();
    const known = recent.getByRole('button', { name: /^RocketChat\/Rocket\.Chat\b/ });
    await known.click();
    await page.waitForURL(app.url + repositoryUrl);
    deepStrictEqual(posts, [{ url: target }], 'reopening a recent repository reuses it');

    await page.goBack();
    await heading.waitFor();
    await input.fill(target + '/pull/40991');
    await page.getByRole('button', { name: 'Open PR #40991', exact: true }).waitFor();
    strictEqual(await page.getByText('Specify branch', { exact: true }).isVisible(), false);
    await input.press('Enter');
    await page.waitForURL(app.url + pullRequestUrl + '/impact');
    await page.getByRole('region', { name: 'Report dock' }).getByRole('tab', { name: 'Impact', selected: true }).waitFor();
    deepStrictEqual(posts, [{ url: target }, { url: target, pullNumber: 40991 }]);
  } finally {
    await context.close();
  }
});

test('a narrow touch map can search, focus a folder, compare layouts and return focus without losing the PR', async () => {
  const { context, page } = await visitor({ width: 320, height: 640 }, { hasTouch: true, isMobile: true, reducedMotion: 'reduce' });
  try {
    await page.goto(app.url + pullRequestUrl);
    await page.getByRole('button', { name:'Open PR #40991', exact:true }).click();
    const map = page.locator('.map3d[data-ready="true"]');
    await map.waitFor({timeout:90000});
    const explore = page.getByRole('button',{name:/^Explore map\b/});
    const toolbarBounds = await map.evaluate((el: Element) => {
      const bounds = el.getBoundingClientRect();
      const buttons = [...el.querySelectorAll('.map3d-top button')].map(btn => btn.getBoundingClientRect()).filter(rect => rect.width && rect.height);
      return buttons.every((r, i) => r.left >= bounds.left && r.right <= bounds.right && buttons.every((other, j) =>
        i === j || Math.min(r.right, other.right) - Math.max(r.left, other.left) < 1 || Math.min(r.bottom, other.bottom) - Math.max(r.top, other.top) < 1));
    });
    ok(toolbarBounds, 'compact PR and layout controls fit inside the map without overlapping');
    await explore.click();
    const panel = page.getByRole('dialog',{name:'Explore visible map'});
    await panel.waitFor();
    const rect = await panel.boundingBox();
    ok(rect && rect.y >= 0 && rect.y + rect.height <= 641 && rect.height >= 130, 'the finder is not clipped by the report pane');
    const choose = async (name: string, layout: string) => {
      const button = panel.getByRole('button',{name,exact:true});
      await button.focus();
      await button.press('Space');
      await page.locator('.map3d[data-layout="' + layout + '"]').waitFor();
      strictEqual(await button.getAttribute('aria-pressed'),'true');
      strictEqual(await explore.getAttribute('aria-description'),'Current layout: ' + name);
    };
    const options=panel.getByRole('group',{name:'Map layout'}).getByRole('button');
    deepStrictEqual(await options.allTextContents(), ['Spatial','Folder Atlas']);
    const before=await map.getAttribute('data-visible-files');
    await choose('Folder Atlas','folders');
    strictEqual(await map.getAttribute('data-visible-files'),before,'layout preserves eligible files');
    await choose('Spatial','refined');
    strictEqual(await map.getAttribute('data-visible-files'),before);
    strictEqual(await map.locator('canvas').count(),1,'both layouts share one canvas');
    await choose('Folder Atlas','folders');
    const firstFolder = panel.getByRole('button',{name:/^Focus folder /}).first();
    const folderName = (await firstFolder.getAttribute('aria-label'))!.slice('Focus folder '.length);
    await firstFolder.click();
    strictEqual(await map.getAttribute('data-folder'),folderName);
    await panel.getByRole('button',{name:'Repository',exact:true}).click();
    strictEqual(await map.getAttribute('data-folder'),'');
    const input = panel.getByRole('textbox',{name:'Find visible files or folders'});
    await input.fill('path-missing-from-this-bounded-view');
    await panel.getByRole('status').filter({hasText:'No matches'}).waitFor();
    await input.press('Escape');
    await panel.waitFor({state:'detached'});
    ok(await explore.evaluate((el:HTMLElement)=>document.activeElement === el),'Escape restores the map navigator trigger');
    strictEqual(new URL(page.url()).pathname,pullRequestUrl);

    await explore.press('Enter');
    await input.fill('RoomProvider');
    await panel.getByRole('button', { name: /^Inspect file .*RoomProvider/ }).first().press('Enter');
    const inspector = page.getByRole('dialog', { name: 'Map file details' });
    await inspector.waitFor();
    await inspector.getByRole('button', { name: 'Close file details' }).press('Escape');
    await inspector.waitFor({ state: 'detached' });
    await page.waitForFunction(() => document.activeElement?.classList.contains('map-nav-trigger'));
    strictEqual(new URL(page.url()).pathname, pullRequestUrl, 'closing the inspector must not leave the selected PR');
    strictEqual(await map.getAttribute('data-visible-files'), before);
  } finally { await context.close(); }
});
