import { fixtureCatalog, fixtureGitRoot } from './support/repository-fixtures.ts';
import { deepStrictEqual, ok, strictEqual } from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { createApp } from '../src/server/app.ts';
import type { OverviewReport } from '../src/server/analysis/overview/report.ts';
import { openStore } from '../src/server/store/store.ts';

/** A throwaway repository at `<root>/acme/app.git` with two commits. */
function createMerge(context: TestContext, first: Record<string, string>, second: Record<string, string>, withGraph = true) {
  const root = mkdtempSync(join(tmpdir(), 'repo-master-overview-'));
  context.after(() => rmSync(root, { recursive: true, force: true }));
  const dir = join(root, 'acme', 'app.git');
  mkdirSync(dir, { recursive: true });
  const git = (...args: string[]) =>
    execFileSync('git', ['-c', 'commit.gpgsign=false', '-C', dir, ...args], { encoding: 'utf8', env: { ...process.env, GIT_CONFIG_COUNT: '0' } }).trim();
  git('init', '-q');
  const commit = (files: Record<string, string>) => {
    for (const [path, content] of Object.entries(files)) {
      mkdirSync(dirname(join(dir, path)), { recursive: true });
      writeFileSync(join(dir, path), content);
    }
    git('add', '-A');
    git('commit', '-q', '-m', 'change');
    return git('rev-parse', 'HEAD');
  };
  const before = commit(first);
  const landed = commit(second);
  const store = openStore(':memory:', []);
  context.after(() => store.close());
  const catalog = [{ owner: 'acme', name: 'app', defaultBranch: 'main', merges: [{ number: 7, url: 'https://github.com/acme/app/pull/7', before, landed }] }];
  const app = createApp({ gitRoot: root, catalog, graph: withGraph ? store.graph : undefined });
  context.after(() => app.close());
  const overview = async () => (await app.inject('/api/repositories/acme/app/merges/7/overview')).json() as OverviewReport;
  return { before, landed, overview, app };
}

const util = 'export function helper() {\n  return 1;\n}\n\nexport function other() {\n  return 2;\n}\n';
const base = { 'lib/util.ts': util, 'docs/guide.md': '# Guide\n', 'Main.kt': 'fun run() {}\n', 'main.go': 'package main\n\nfunc Run() {}\n' };

test('overview groups files, lists changed symbols and states full coverage', async (context) => {
  const merge = createMerge(context, base, {
    ...base,
    'lib/util.ts': util.replace('return 1;', 'return 11;'),
    'lib/util.test.ts': 'export {};\n',
    'docs/guide.md': '# Guide\n\nMore.\n',
    '.changeset/calm-owls.md': '---\n---\nNote\n',
  });
  const report = await merge.overview();
  strictEqual(report.state, 'available');
  strictEqual(report.scope, `acme/app · PR #7 · ${merge.before.slice(0, 7)} → ${merge.landed.slice(0, 7)}`);
  deepStrictEqual(report.groups.map((group) => `${group.id}:${group.count}`), ['source:1', 'tests:1', 'docs:1', 'changesets:1']);
  deepStrictEqual(report.symbols, [{ path: 'lib/util.ts', symbols: [{ id: 'symbol:lib/util.ts#helper', name: 'helper', kind: 'function', side: 'landed' }] }]);
  strictEqual(report.additions, 7);
  strictEqual(report.deletions, 1);
  deepStrictEqual(report.languages, ['Markdown', 'TypeScript']);
  strictEqual(report.baseLabel, merge.before.slice(0, 7));
  strictEqual(report.mergeLabel, merge.landed.slice(0, 7));
  strictEqual(report.coverage.state, 'full');
  ok(report.coverage.sentence.startsWith('Analyzed symbols in all 2 changed source files.'), report.coverage.sentence);
});

test('overview lists a changed Kotlin file at file level without a warning', async (context) => {
  const merge = createMerge(context, base, { ...base, 'lib/util.ts': util.replace('return 1;', 'return 11;'), 'Main.kt': 'fun run() { println() }\n' });
  const report = await merge.overview();
  strictEqual(report.coverage.state, 'file-level');
  ok(report.coverage.sentence.includes('Analyzed symbols in all 1 changed source file.'), report.coverage.sentence);
  ok(report.coverage.sentence.includes('Listed at file level: Kotlin (1 file).'), report.coverage.sentence);
  ok(!/unavailable|Not analyzed/.test(report.coverage.sentence), report.coverage.sentence);
});

test('overview does not list JavaScript as unavailable', async (context) => {
  const js = { 'lib/util.js': 'export function helper() {\n  return 1;\n}\n', 'ui/Card.jsx': "import { helper } from '../lib/util.js';\nexport const Card = () => helper();\n" };
  const merge = createMerge(context, js, { ...js, 'lib/util.js': js['lib/util.js'].replace('return 1;', 'return 2;'), 'ui/Card.jsx': js['ui/Card.jsx'] + '// edited\n' });
  const report = await merge.overview();
  strictEqual(report.state, 'available');
  strictEqual(report.coverage.state, 'full');
  ok(!report.coverage.sentence.includes('unavailable'), report.coverage.sentence);
  ok(report.coverage.sentence.includes('Languages analyzed: JavaScript.'), report.coverage.sentence);
  strictEqual(report.symbols[0]?.path, 'lib/util.js');
});

test('overview reports missing coverage when no index is available', async (context) => {
  const merge = createMerge(context, base, { ...base, 'lib/util.ts': util.replace('return 1;', 'return 11;') }, false);
  const report = await merge.overview();
  strictEqual(report.coverage.state, 'missing');
  deepStrictEqual(report.symbols, []);
  ok(report.coverage.sentence.startsWith('No symbols were analyzed: 1 file of TypeScript had no index entry.'), report.coverage.sentence);
});

test('overview of a docs-only change needs no symbols', async (context) => {
  const merge = createMerge(context, base, { ...base, 'docs/guide.md': '# Guide\n\nMore.\n' });
  const report = await merge.overview();
  deepStrictEqual(report.groups.map((group) => `${group.id}:${group.count}`), ['docs:1']);
  strictEqual(report.coverage.state, 'full');
  ok(report.coverage.sentence.includes('1 file changed without symbols (1 doc); they are listed at file level.'), report.coverage.sentence);
});

test('overview is unavailable without local Git data and unknown merges are rejected', async (context) => {
  const app = createApp({ catalog: fixtureCatalog });
  context.after(() => app.close());
  const unavailable = (await app.inject('/api/repositories/RocketChat/Rocket.Chat/merges/40991/overview')).json() as { state: string; reason: string };
  strictEqual(unavailable.state, 'unavailable');
  strictEqual((await app.inject('/api/repositories/RocketChat/Rocket.Chat/merges/1/overview')).statusCode, 404);
});

// Integration checks against the public fixtures. Populate them with `npm run fixture:fetch`.
const gitRoot = fixtureGitRoot;

async function fixtureOverview(context: TestContext, path: string) {
  const store = openStore(':memory:', []);
  const app = createApp({ gitRoot, catalog: fixtureCatalog, graph: store.graph });
  context.after(async () => {
    await app.close();
    store.close();
  });
  return (await app.inject(`/api/repositories/${path}/overview`)).json() as OverviewReport;
}

test('Rocket.Chat #40991 overview shows two source files, one changeset and both changed symbols', async (context) => {
  const report = await fixtureOverview(context, 'RocketChat/Rocket.Chat/merges/40991');
  strictEqual(report.state, 'available');
  deepStrictEqual(report.groups.map((group) => `${group.id}:${group.count}`), ['source:2', 'changesets:1']);
  const names = report.symbols.flatMap((entry) => entry.symbols.map((symbol) => symbol.name));
  ok(names.includes('useOpenRoom') && names.includes('RoomProvider'), names.join(', '));
  strictEqual(report.coverage.state, 'full');
});

test('Rocket.Chat #43647 overview shows a tests group', async (context) => {
  const report = await fixtureOverview(context, 'RocketChat/Rocket.Chat/merges/43647');
  const tests = report.groups.find((group) => group.id === 'tests');
  ok(tests && tests.count > 0, report.groups.map((group) => `${group.id}:${group.count}`).join(', '));
  strictEqual(report.groups.reduce((sum, group) => sum + group.count, 0), report.changedFiles);
});

test('GitHub CLI #15238 overview analyzes Go symbols and names the language', async (context) => {
  const report = await fixtureOverview(context, 'cli/cli/merges/15238');
  strictEqual(report.coverage.state, 'full');
  ok(report.coverage.sentence.includes('Languages analyzed: Go.'), report.coverage.sentence);
  ok(!report.coverage.sentence.includes('unavailable'), report.coverage.sentence);
  ok(report.symbols.some((entry) => entry.path === 'pkg/cmd/pr/review/review.go' && entry.symbols.some((symbol) => symbol.name === 'reviewRun')));
});
