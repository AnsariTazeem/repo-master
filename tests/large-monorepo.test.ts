import { deepStrictEqual, ok, strictEqual } from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { createApp } from '../src/server/app.ts';
import { inspectLandedChanges } from '../src/server/git/index.ts';
import { buildPackageMap, dependentPackages, forgetWorkspaces, loadWorkspace } from '../src/server/packages/index.ts';
import { aliasDependencyOf, createSyntheticMonorepo, dependenciesOf, packageDir } from './support/synthetic-monorepo.ts';

type Monorepo = Awaited<ReturnType<typeof createSyntheticMonorepo>>;
let repo: Monorepo;
let gitRoot: string;
let app: ReturnType<typeof createApp>;
let buildMs = 0;
const rssBefore = process.memoryUsage().rss;

before(async () => {
  const started = performance.now();
  repo = await createSyntheticMonorepo();
  buildMs = performance.now() - started;
  gitRoot = mkdtempSync(join(tmpdir(), 'repo-master-large-'));
  mkdirSync(join(gitRoot, 'acme'));
  symlinkSync(repo.dir, join(gitRoot, 'acme', 'mono.git'));
  app = createApp({
    gitRoot,
    mapNodeCap: 12,
    catalog: [
      {
        owner: 'acme',
        name: 'mono',
        defaultBranch: 'main',
        merges: [{ number: 7, url: 'https://github.com/acme/mono/pull/7', before: repo.before, landed: repo.landed }],
      },
    ],
  });
});

after(async () => {
  await app?.close();
  forgetWorkspaces();
  repo?.remove();
  rmSync(gitRoot, { recursive: true, force: true });
});

test('the synthetic monorepo has the requested size', () => {
  strictEqual(repo.packages, 40);
  ok(repo.totalFiles >= 120_000);
  ok(buildMs < 60_000, `building took ${buildMs} ms`);
});

test('first merge inventory and package structure arrive within the time budget', async () => {
  const started = performance.now();
  const { files } = await inspectLandedChanges(repo.dir, repo.before, repo.landed);
  const workspace = await loadWorkspace(repo.dir, repo.landed);
  const elapsed = performance.now() - started;
  ok(elapsed < 15_000, `took ${elapsed} ms`);
  deepStrictEqual(files.map((file) => file.path).sort(), [...repo.changedPaths].sort());
  strictEqual(workspace.totalFiles, repo.totalFiles);
  strictEqual(workspace.partial, undefined);
});

test('packages and cross-package edges match the generated workspace', async () => {
  const workspace = await loadWorkspace(repo.dir, repo.landed);
  strictEqual(workspace.packages.length, 40);
  ok(workspace.packages.every((pkg) => pkg.kind === 'pnpm' && pkg.fileCount === 3000 + (pkg.path === packageDir(5) ? 1 : 0)));
  const expected = new Set<string>();
  for (let n = 0; n < 40; n += 1) {
    for (const dep of [...dependenciesOf(n), ...(aliasDependencyOf(n) === undefined ? [] : [aliasDependencyOf(n)!])]) expected.add(`${packageDir(n)}>${packageDir(dep)}`);
  }
  deepStrictEqual(new Set(workspace.edges.map((edge) => `${edge.from}>${edge.to}`)), expected);
  ok(dependentPackages(workspace, [packageDir(5)], 1).includes(packageDir(6)));
});

test('the map payload never exceeds the node cap and aggregates the rest', async () => {
  const workspace = await loadWorkspace(repo.dir, repo.landed);
  const map = buildPackageMap(workspace, { cap: 10 });
  strictEqual(map.nodes.length, 10);
  strictEqual(map.nodes.at(-1)?.kind, 'aggregate');
  strictEqual(map.aggregated?.packages, 31);
  ok(map.edges.every((edge) => map.nodes.some((node) => node.id === edge.from) && map.nodes.some((node) => node.id === edge.to)));
  strictEqual(map.nodes.reduce((sum, node) => sum + node.fileCount, 0), workspace.packages.reduce((sum, pkg) => sum + pkg.fileCount, 0));

  const response = await app.inject(`/api/repositories/acme/mono/map?revision=${repo.landed}`);
  strictEqual(response.statusCode, 200);
  ok(response.json().nodes.length <= 12);
  ok(response.body.length < 20_000);
});

test('a selected merge highlights its package and the packages that depend on it', async () => {
  const response = await app.inject(`/api/repositories/acme/mono/map?revision=${repo.landed}&merge=7`);
  const { nodes } = response.json() as { nodes: Array<{ id: string; role?: string; changedFiles?: number }> };
  const changed = nodes.filter((node) => node.role === 'changed');
  deepStrictEqual(changed.map((node) => [node.id, node.changedFiles]), [[packageDir(5), 2]]);
  const dependents = nodes.filter((node) => node.role === 'dependent').map((node) => node.id).sort();
  deepStrictEqual(dependents, [6, 7, 8, 9, 10, 11].map(packageDir));
  strictEqual((await app.inject(`/api/repositories/acme/mono/map?revision=${repo.landed}&merge=99`)).statusCode, 404);
});

test('a package expands to its files one page at a time', async () => {
  const first = (await app.inject(`/api/repositories/acme/mono/map/files?revision=${repo.landed}&package=${packageDir(5)}&limit=10`)).json();
  strictEqual(first.files.length, 10);
  strictEqual(first.nextOffset, 10);
  ok(first.files.every((path: string) => path.startsWith(`${packageDir(5)}/`)));
  const second = (await app.inject(`/api/repositories/acme/mono/map/files?revision=${repo.landed}&package=${packageDir(5)}&limit=10&offset=10`)).json();
  strictEqual(second.files.some((path: string) => first.files.includes(path)), false);
  const last = (await app.inject(`/api/repositories/acme/mono/map/files?revision=${repo.landed}&package=${packageDir(5)}&limit=12&offset=2995`)).json();
  strictEqual(last.files.length, 6);
  strictEqual(last.nextOffset, null);
  strictEqual((await app.inject(`/api/repositories/acme/mono/map/files?revision=${repo.landed}&package=${packageDir(5)}&limit=13`)).statusCode, 400);
});

test('the tree endpoint pages a large directory instead of returning it whole', async () => {
  const url = `/api/repositories/acme/mono/tree?revision=${repo.landed}&path=${packageDir(5)}/src/d00`;
  const first = (await app.inject(`${url}&limit=25`)).json();
  strictEqual(first.entries.length, 25);
  strictEqual(first.total, 60);
  strictEqual(first.nextOffset, 25);
  const last = (await app.inject(`${url}&limit=25&offset=50`)).json();
  strictEqual(last.entries.length, 10);
  strictEqual(last.nextOffset, undefined);
  strictEqual((await app.inject(`${url}&limit=0`)).statusCode, 400);
  strictEqual((await app.inject(`${url}&offset=-1`)).statusCode, 400);
});

test('a file budget overrun ends as a partial result with its reason', async () => {
  const partial = await loadWorkspace(repo.dir, repo.before, { maxFiles: 5000, timeMs: 30_000, fetch: { maxBytes: 1 << 20, maxFiles: 100 }, sampleFilesPerPackage: 1 });
  strictEqual(partial.totalFiles, 5000);
  ok(partial.partial?.includes('more than 5000 files'));
  const map = buildPackageMap(partial);
  ok(map.partial?.includes('5000'));
});

test('a time budget overrun ends as a partial result and does not hang', async () => {
  const started = performance.now();
  const partial = await loadWorkspace(repo.dir, repo.landed, { maxFiles: 1_000_000, timeMs: 1, fetch: { maxBytes: 1 << 20, maxFiles: 100 }, sampleFilesPerPackage: 1 });
  ok(performance.now() - started < 15_000);
  ok(partial.totalFiles < repo.totalFiles);
  ok(partial.partial?.includes('longer than'));
});

test('server memory stays bounded while the whole tree is read', async () => {
  forgetWorkspaces();
  global.gc?.();
  const workspace = await loadWorkspace(repo.dir, repo.landed);
  ok(workspace.totalFiles > 100_000);
  const growthMb = (process.memoryUsage().rss - rssBefore) / 1024 / 1024;
  ok(growthMb < 700, `resident memory grew by ${growthMb.toFixed(0)} MB`);
});
