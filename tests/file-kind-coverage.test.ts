import { deepStrictEqual, ok, strictEqual } from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { createApp } from '../src/server/app.ts';
import type { ImpactReport } from '../src/server/analysis/impact/report.ts';
import type { OverviewReport } from '../src/server/analysis/overview/report.ts';
import { openStore } from '../src/server/store/store.ts';
import { createFileKindRepo, kindMerges } from './support/file-kind-repo.ts';

function setup(context: TestContext) {
  const repo = createFileKindRepo(context);
  const store = openStore(':memory:', []);
  const app = createApp({ gitRoot: repo.root, catalog: repo.catalog, graph: store.graph });
  context.after(async () => {
    await app.close();
    store.close();
  });
  const get = async <Report>(merge: number, view: string) => (await app.inject(`/api/repositories/acme/app/merges/${merge}/${view}`)).json() as Report;
  return { impact: (merge: number) => get<ImpactReport>(merge, 'impact'), overview: (merge: number) => get<OverviewReport>(merge, 'overview'), app };
}

const effectFor = (report: ImpactReport, path: string) => report.effects.flatMap((section) => section.files).find((file) => file.path === path)!;
const evidence = (report: ImpactReport, path: string) => effectFor(report, path).lines.filter((line) => line.path).map((line) => `${line.path}:${line.line}`);

test('a mixed merge distinguishes indexed findings from changes assessed only at file level', async (context) => {
  const { impact, overview } = setup(context);
  const report = await impact(kindMerges.mixed);
  strictEqual(report.state, 'available');
  ok(report.findings.every((finding) => finding.traversal === 'indexed'), JSON.stringify(report.findings.map((finding) => [finding.changed.path, finding.traversal])));
  deepStrictEqual(report.coverage.limits.filter((limit) => limit.kind === 'out-of-scope').map((limit) => limit.paths), [
    ['README.md', 'package-lock.json', 'package.json'],
  ]);
  const summary = await overview(kindMerges.mixed);
  strictEqual(summary.coverage.state, 'full');
  ok(!/unavailable|Not analyzed/.test(summary.coverage.sentence), summary.coverage.sentence);
});

test('impact lists the importers of changed styles and data, the page that loads a script, and each with its line', async (context) => {
  const { impact } = setup(context);
  const report = await impact(kindMerges.mixed);
  deepStrictEqual(evidence(report, 'src/card.css'), ['src/Card.tsx:1']);
  deepStrictEqual(evidence(report, 'src/settings.json'), ['src/Card.tsx:2']);
  deepStrictEqual(evidence(report, 'src/styles/_vars.scss'), ['src/styles/theme.scss:1']);
  const script = report.findings.find((finding) => finding.changed.path === 'public/main.js')!;
  deepStrictEqual(script.dependents.map((dependent) => [dependent.node.path, dependent.path[0].kind, dependent.path[0].span.startLine]), [['public/index.html', 'html-scripts', 4]]);
  const css = effectFor(report, 'src/card.css');
  ok(css.lines.some((line) => line.text === 'Changed selectors: .card, .card-title'), JSON.stringify(css.lines));
  ok(css.lines.some((line) => line.text === 'Changed custom properties: --gap'));
});

test('impact describes each kind with exact dependency versions, keys, headings and sizes', async (context) => {
  const { impact } = setup(context);
  const report = await impact(kindMerges.mixed);
  const manifest = effectFor(report, 'package.json').lines.map((line) => line.text);
  ok(manifest.includes('Changed react from 18.2.0 to 18.3.1 (runtime)'), manifest.join('|'));
  ok(manifest.includes('Scripts changed: build'));
  ok(manifest.includes('package-lock.json: 1 resolved package changed (0 added, 0 removed, 1 on another version)'), manifest.join('|'));
  strictEqual(effectFor(report, 'package.json').summary, 'Changes the manifest of package shop');
  deepStrictEqual(effectFor(report, 'src/settings.json').lines.map((line) => line.text).slice(0, 2), ['Top-level keys added: tax', 'Top-level keys changed: base']);
  deepStrictEqual(effectFor(report, 'README.md').lines.map((line) => line.text), ['Changed headings: Usage']);
  deepStrictEqual(effectFor(report, 'src/logo.png').lines[0].text, 'Size 8 B -> 12 B');
  ok(effectFor(report, 'public/index.html').lines.some((line) => line.text === 'Changed form fields: email'));
  strictEqual(effectFor(report, 'package-lock.json').summary, 'Generated from package.json, which changed in this merge');
});

test('a merge of only docs and config shows a neutral line and no warning', async (context) => {
  const { impact, overview } = setup(context);
  const report = await impact(kindMerges.docsAndConfig);
  deepStrictEqual(report.findings.map((finding) => [finding.changed.path, finding.traversal, finding.dependents.length]), [['config.yml', 'indexed', 0]]);
  deepStrictEqual(report.coverage.limits.filter((limit) => limit.kind === 'out-of-scope').map((limit) => limit.paths), [
    ['.github/workflows/ci.yml', 'README.md'],
  ]);
  const ci = effectFor(report, '.github/workflows/ci.yml').lines.map((line) => line.text);
  deepStrictEqual(ci, ['Jobs changed: test', 'Steps of test changed: Test']);
  const summary = await overview(kindMerges.docsAndConfig);
  strictEqual(summary.coverage.state, 'full');
  ok(summary.coverage.sentence.includes('3 files changed without symbols'), summary.coverage.sentence);
  ok(summary.coverage.sentence.includes('they are listed at file level'), summary.coverage.sentence);
});

test('Ruby and C# files are listed at file level, never as unavailable', async (context) => {
  const { impact, overview } = setup(context);
  const report = await impact(kindMerges.otherLanguages);
  deepStrictEqual(report.coverage.limits.map(({ kind, count, paths }) => [kind, count, paths]), [
    ['out-of-scope', 2, ['Tool/Program.cs', 'lib/report.rb']],
  ]);
  deepStrictEqual(report.effects.map((section) => [section.group, section.files.map((file) => file.summary)]), [['file-level', ['Listed at file level', 'Listed at file level']]]);
  const summary = await overview(kindMerges.otherLanguages);
  strictEqual(summary.coverage.state, 'file-level');
  ok(summary.coverage.sentence.includes('Listed at file level: C# (1 file), Ruby (1 file).'), summary.coverage.sentence);
  ok(!/unavailable/.test(summary.coverage.sentence));
});

test('the diff of each kind renders text hunks and binary files report sizes', async (context) => {
  const { app } = setup(context);
  const read = async (path: string) => (await app.inject(`/api/repositories/acme/app/merges/${kindMerges.mixed}/files?path=${encodeURIComponent(path)}`)).json();
  for (const path of ['src/card.css', 'public/index.html', 'src/settings.json', 'config.yml', 'README.md', 'package-lock.json']) {
    strictEqual((await read(path)).state, 'available', path);
  }
  const png = await read('src/logo.png');
  strictEqual(png.state, 'binary');
  deepStrictEqual(png.sizes, { before: 8, after: 12 });
});
