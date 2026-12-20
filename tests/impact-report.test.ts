import { fixtureCatalog } from './support/repository-fixtures.ts';
import { deepStrictEqual, ok, strictEqual } from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { createApp } from '../src/server/app.ts';
import { buildImpactReport, type ImpactReport } from '../src/server/analysis/impact/report.ts';
import { openStore } from '../src/server/store/store.ts';

/** A throwaway repository at `<root>/acme/app.git` with two commits. */
function createMerge(context: TestContext, first: Record<string, string>, second: Record<string, string>) {
  const root = mkdtempSync(join(tmpdir(), 'repo-master-impact-'));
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
  const app = createApp({ gitRoot: root, catalog, graph: store.graph });
  context.after(() => app.close());
  const impact = async (query = '') => (await app.inject(`/api/repositories/acme/app/merges/7/impact${query}`)).json() as ImpactReport;
  return { before, landed, impact, app, root, repository: catalog[0] };
}

const util = 'export function helper() {\n  return 1;\n}\n\nexport function other() {\n  return 2;\n}\n';
const files = {
  'lib/util.ts': util,
  'ui/Card.tsx': "import { helper } from '../lib/util';\nexport function Card() {\n  return helper();\n}\n",
  'ui/Page.tsx': "import { Card } from './Card';\nexport function Page() {\n  return <Card />;\n}\n",
  'ui/Shell.tsx': "import { Page } from './Page';\nexport function Shell() {\n  return <Page />;\n}\n",
  'docs/guide.md': '# Guide\n',
};

test('reports changed symbols, dependents with hop counts and evidenced paths', async (context) => {
  const merge = createMerge(context, files, { ...files, 'lib/util.ts': util.replace('return 1;', 'return 11;'), 'docs/guide.md': '# Guide\n\nMore.\n' });
  const report = await merge.impact();
  strictEqual(report.state, 'available');
  deepStrictEqual(report.depth, { default: 2, max: 5, requested: 2 });

  const symbols = report.findings.filter((finding) => finding.changed.scope === 'symbol');
  deepStrictEqual(symbols.map((finding) => finding.changed.id), ['symbol:lib/util.ts#helper']);
  const [helper] = symbols;
  strictEqual(helper.changed.effect, 'direct');
  deepStrictEqual(helper.changed.lines, { before: 2, after: 2 });
  deepStrictEqual(helper.dependents.map((item) => `${item.node.name}:${item.hops}:${item.effect}`), ['Card:1:possible', 'Page:2:possible']);
  strictEqual(helper.hidden.depth, 1);
  ok(helper.hidden.reason[0].includes('beyond 2 hops'));

  const page = helper.dependents[1];
  deepStrictEqual(page.path.map((step) => `${step.from.name}-${step.kind}->${step.to.name}`), ['Page-renders->Card', 'Card-calls->helper']);
  deepStrictEqual(page.path.map((step) => [step.path, step.span.startLine, step.revision]), [
    ['ui/Page.tsx', 3, merge.landed],
    ['ui/Card.tsx', 3, merge.landed],
  ]);

  const guide = report.findings.find((finding) => finding.changed.path === 'docs/guide.md')!;
  strictEqual(guide, undefined, 'documentation is not a finding without symbols');
  deepStrictEqual(report.coverage.limits.map(({ kind, paths }) => ({ kind, paths })), [
    { kind: 'dependents-checked', paths: [] }, { kind: 'out-of-scope', paths: ['docs/guide.md'] },
  ]);
  const docs = report.effects.find((section) => section.group === 'docs')!;
  strictEqual(docs.files[0].path, 'docs/guide.md');
  strictEqual(docs.files[0].summary, 'Documentation changed');
});

test('expands one finding to five hops and rejects invalid depths', async (context) => {
  const merge = createMerge(context, files, { ...files, 'lib/util.ts': util.replace('return 1;', 'return 11;') });
  const helper = 'symbol:lib/util.ts#helper';
  const expanded = (await merge.impact(`?depth=5&endpoint=${encodeURIComponent(helper)}`)).findings.find((finding) => finding.changed.id === helper)!;
  deepStrictEqual(expanded.dependents.map((item) => `${item.node.name}:${item.hops}`), ['Card:1', 'Page:2', 'Shell:3']);
  strictEqual(expanded.depth, 5);

  const others = (await merge.impact(`?depth=5&endpoint=${encodeURIComponent('symbol:other')}`)).findings.find((finding) => finding.changed.id === helper)!;
  strictEqual(others.dependents.length, 2);

  for (const depth of ['0', '6', 'x']) {
    strictEqual((await merge.app.inject(`/api/repositories/acme/app/merges/7/impact?depth=${depth}`)).statusCode, 400);
  }
});

test('a removed symbol is found on the before revision with its callers', async (context) => {
  const merge = createMerge(context, files, { ...files, 'lib/util.ts': 'export function other() {\n  return 2;\n}\n' });
  const report = await merge.impact();
  const removed = report.findings.find((finding) => finding.changed.id === 'symbol:lib/util.ts#helper')!;
  strictEqual(removed.changed.side, 'before');
  deepStrictEqual(removed.changed.lines, { before: 1 });
  deepStrictEqual(removed.dependents.map((item) => item.node.name), ['Card', 'Page']);
  strictEqual(removed.dependents[0].path[0].revision, merge.before);
});

test('changed lines outside any symbol become a file-level finding with its importers', async (context) => {
  const merge = createMerge(context, files, { ...files, 'lib/util.ts': `export const flag = true;\n\n${util}` });
  const report = await merge.impact();
  const file = report.findings.find((finding) => finding.changed.id === 'file:lib/util.ts')!;
  strictEqual(file.changed.scope, 'file');
  strictEqual(file.traversal, 'indexed');
  deepStrictEqual(file.dependents.map((item) => `${item.node.path}:${item.hops}:${item.path[0].kind}`), ['ui/Card.tsx:1:imports', 'ui/Page.tsx:2:imports']);
});

test('a Kotlin-only merge lists the change but reports why dependencies were not assessed', async (context) => {
  const merge = createMerge(
    context,
    { 'cmd/Main.kt': 'fun main() {}\n', 'README.md': '# App\n' },
    { 'cmd/Main.kt': 'fun main() { run() }\n', 'README.md': '# App\n' },
  );
  const report = await merge.impact();
  strictEqual(report.state, 'available');
  deepStrictEqual(report.findings, []);
  deepStrictEqual(report.coverage.limits.map(({ kind, count, paths }) => [kind, count, paths]), [
    ['out-of-scope', 1, ['cmd/Main.kt']],
  ]);
  ok(report.coverage.limits[0].detail.includes('does not support the language'));
  deepStrictEqual(
    report.effects.map((section) => [section.group, section.files.map((file) => [file.path, file.summary])]),
    [['file-level', [['cmd/Main.kt', 'Listed at file level']]]],
  );
  strictEqual(report.summary.dependents, 0);
});

test('a Go merge maps hunks to functions and reports the calling function as a dependent', async (context) => {
  const files = {
    'util/util.go': 'package util\n\nfunc Format(v string) string {\n\treturn v\n}\n',
    'cmd/main.go': 'package main\n\nimport "example.com/app/util"\n\nfunc main() {\n\tutil.Format("x")\n}\n',
  };
  const merge = createMerge(context, files, { ...files, 'util/util.go': files['util/util.go'].replace('return v', 'return v + "!"') });
  const report = await merge.impact();
  strictEqual(report.state, 'available');
  const finding = report.findings.find((item) => item.changed.id === 'symbol:util/util.go#Format')!;
  strictEqual(finding.changed.scope, 'symbol');
  strictEqual(finding.changed.language, 'go');
  deepStrictEqual(finding.dependents.map((item) => [item.node.id, item.hops, item.path[0].kind]), [['symbol:cmd/main.go#main', 1, 'calls']]);
  deepStrictEqual(report.coverage.limits, [{ kind: 'dependents-checked', detail: 'Checked 1 file that import the changed code', count: 1, paths: [] }]);
});

test('a merge of .js and .jsx files gets symbol findings and dependents', async (context) => {
  const js = {
    'lib/util.js': 'export function helper() {\n  return 1;\n}\n',
    'ui/Card.jsx': "import { helper } from '../lib/util.js';\nexport function Card() {\n  return helper();\n}\n",
    'ui/Page.jsx': "import { Card } from './Card.jsx';\nexport function Page() {\n  return <Card />;\n}\n",
    'tools/run.mjs': "import { helper } from '../lib/util.js';\nexport const run = () => helper();\n",
    'tools/old.cjs': 'function legacy() {\n  return 1;\n}\nmodule.exports = { legacy };\n',
  };
  const merge = createMerge(context, js, {
    ...js,
    'lib/util.js': js['lib/util.js'].replace('return 1;', 'return 11;'),
    'tools/old.cjs': js['tools/old.cjs'].replace('return 1;', 'return 2;'),
  });
  const report = await merge.impact();
  strictEqual(report.state, 'available');
  const helper = report.findings.find((finding) => finding.changed.id === 'symbol:lib/util.js#helper');
  ok(helper, 'the changed function is a symbol finding');
  strictEqual(helper.traversal, 'indexed');
  deepStrictEqual(helper.dependents.map((item) => `${item.node.name}:${item.hops}`).sort(), ['Card:1', 'Page:2', 'run:1']);
  ok(report.findings.some((finding) => finding.changed.id === 'symbol:tools/old.cjs#legacy'));
  deepStrictEqual(report.coverage.limits, [{ kind: 'dependents-checked', detail: 'Checked 3 files that import the changed code', count: 3, paths: [] }]);
});

test('reports unavailable when no local Git data exists', async (context) => {
  const app = createApp({ gitRoot: join(tmpdir(), 'repo-master-missing-root'), catalog: fixtureCatalog });
  context.after(() => app.close());
  const response = await app.inject('/api/repositories/cli/cli/merges/15238/impact');
  strictEqual(response.json().state, 'unavailable');
  strictEqual((await app.inject('/api/repositories/cli/cli/merges/1/impact')).statusCode, 404);
});

test('a reader can verify both sides of the edit and every dependency edge against pinned Git source', async (context) => {
  const merge = createMerge(context, files, { ...files, 'lib/util.ts': util.replace('return 1;', 'return 11;') });
  const report = await merge.impact();
  const finding = report.findings.find((entry) => entry.changed.name === 'helper')!;
  const read = async (revision: string, path: string, line: number) => {
    const url = '/api/repositories/acme/app/source?' + new URLSearchParams({ revision, path, start: String(line), end: String(line) });
    const response = await merge.app.inject(url);
    strictEqual(response.statusCode, 200);
    return response.json().lines[0].text.trim();
  };
  strictEqual(await read(report.comparison.before, finding.changed.path, finding.changed.lines!.before!), 'return 1;');
  strictEqual(await read(report.comparison.landed, finding.changed.path, finding.changed.lines!.after!), 'return 11;');
  const path = finding.dependents.find((entry) => entry.node.name === 'Page')!.path;
  deepStrictEqual(await Promise.all(path.map((edge) => read(edge.revision, edge.path, edge.span.startLine))), [
    'return <Card />;', 'return helper();',
  ]);
});

test('zero resolved dependents with an indexed endpoint differs from an unavailable index', async (context) => {
  const merge = createMerge(context, { 'lib/util.ts': util }, { 'lib/util.ts': util.replace('return 1;', 'return 11;') });
  const indexed = await merge.impact();
  strictEqual(indexed.summary.dependents, 0);
  ok(indexed.findings.length && indexed.findings.every((item) => item.traversal === 'indexed'));
  deepStrictEqual(indexed.coverage.limits.map((limit) => limit.kind), ['dependents-checked']);

  const noIndex = await buildImpactReport(merge.repository, merge.repository.merges[0], { gitRoot: merge.root });
  strictEqual(noIndex.state, 'available');
  if (noIndex.state !== 'available') throw Error('Expected a file-level comparison');
  strictEqual(noIndex.summary.changedFiles, 1);
  ok(noIndex.findings.length && noIndex.findings.every((item) => item.traversal === 'unavailable'));
  deepStrictEqual(noIndex.coverage.limits.map((limit) => [limit.kind, limit.paths]), [['out-of-scope', ['lib/util.ts']]]);
});

test('separates computed imports from missing static imports and counts a file once per reason', async (context) => {
  const merge = createMerge(context, { 'lib/util.ts': util }, {
    'lib/util.ts': "import 'some-external-package';\nimport './missing-a';\nimport './missing-b';\nexport function load(name: string) { return import(name); }\n",
  });
  const report = await merge.impact();
  const limits = report.coverage.limits.filter((item) => item.kind === 'unresolved-reference');
  deepStrictEqual(limits.map(({ count, paths }) => [count, paths]), [[1, ['lib/util.ts']], [1, ['lib/util.ts']]]);
  ok(report.coverage.limits.some((limit) => limit.kind === 'out-of-scope' && limit.detail.includes('external package')));
  ok(limits.some((limit) => limit.detail.includes('dynamic import')));
  ok(limits.some((limit) => limit.detail.includes('could not be located')));
});
