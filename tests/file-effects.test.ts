import { deepStrictEqual, ok, strictEqual } from 'node:assert/strict';
import { test } from 'node:test';
import { dependencyChanges, describeFileEffect, effectGroup, generatedFrom, lockEntries, selectorsByLine, type EffectInput } from '../src/server/analysis/impact/file-effects.ts';
import { parseHunks } from '../src/server/merges/file-patch.ts';

const revision = { before: 'a'.repeat(40), landed: 'b'.repeat(40) };
const input = (path: string, before: string | undefined, after: string | undefined, extra: Partial<EffectInput> = {}): EffectInput => ({
  file: { path, status: 'M' },
  before,
  after,
  hunks: [],
  dependents: [],
  changedPaths: [path],
  revision,
  ...extra,
});
const lines = (path: string, before: string | undefined, after: string | undefined, extra: Partial<EffectInput> = {}) =>
  describeFileEffect(input(path, before, after, extra))!.lines.map((line) => line.text);

test('files without symbols land in their per-kind sections', () => {
  const expected: Record<string, string | undefined> = {
    'a.css': 'style', 'page.html': 'markup', 'data.json': 'data', 'package.json': 'manifest', 'tsconfig.json': 'config',
    'vite.config.ts': 'config', '.github/workflows/ci.yml': 'ci', Dockerfile: 'ci', 'docker-compose.yml': 'ci', 'README.md': 'docs',
    'logo.png': 'assets', 'package-lock.json': 'generated', 'main.rb': 'file-level', 'src/a.ts': undefined,
  };
  for (const [path, group] of Object.entries(expected)) strictEqual(effectGroup(path), group, path);
});

test('stylesheet hunks give changed selectors and custom properties', () => {
  const before = '.card {\n  color: red;\n}\n:root {\n  --gap: 4px;\n}\n';
  const after = '.card {\n  color: blue;\n}\n:root {\n  --gap: 8px;\n}\n';
  const patch = '@@ -1,6 +1,6 @@\n .card {\n-  color: red;\n+  color: blue;\n }\n :root {\n-  --gap: 4px;\n+  --gap: 8px;\n }\n';
  strictEqual(selectorsByLine(after).get(2), '.card');
  deepStrictEqual(lines('a.css', before, after, { hunks: parseHunks(patch) }), ['Changed selectors: .card, :root', 'Changed custom properties: --gap']);
});

test('package.json lists dependency changes with versions and scope, and scripts', () => {
  const before = JSON.stringify({ dependencies: { a: '1.0.0', b: '2.0.0' }, devDependencies: { t: '1.0.0' }, scripts: { test: 'x' } });
  const after = JSON.stringify({ dependencies: { a: '1.1.0', c: '3.0.0' }, devDependencies: { t: '1.0.0' }, scripts: { test: 'y', build: 'z' } });
  deepStrictEqual(dependencyChanges(before, after).map((change) => [change.name, change.from, change.to, change.dev]), [
    ['a', '1.0.0', '1.1.0', false], ['b', '2.0.0', undefined, false], ['c', undefined, '3.0.0', false],
  ]);
  const effect = describeFileEffect(
    input('package.json', before, after, {
      owner: 'app',
      lockfiles: [{ path: 'package-lock.json', before: JSON.stringify({ packages: { 'node_modules/a': { version: '1.0.0' } } }), after: JSON.stringify({ packages: { 'node_modules/a': { version: '1.1.0' }, 'node_modules/c': { version: '3.0.0' } } }) }],
    }),
  )!;
  strictEqual(effect.summary, 'Changes the manifest of package app');
  ok(effect.lines.some((line) => line.text === 'Changed a from 1.0.0 to 1.1.0 (runtime)'));
  ok(effect.lines.some((line) => line.text === 'Removed b 2.0.0 (runtime)'));
  ok(effect.lines.some((line) => line.text === 'Scripts added: build'));
  ok(effect.lines.some((line) => line.text === 'package-lock.json: 2 resolved packages changed (1 added, 0 removed, 1 on another version)'));
});

test('lockfiles of several formats are counted by resolved package', () => {
  strictEqual(lockEntries('yarn.lock', 'a@^1.0.0:\n  version "1.2.0"\n')!.get('a')!.has('1.2.0'), true);
  strictEqual(lockEntries('Cargo.lock', '[[package]]\nname = "x"\nversion = "0.1.0"\n')!.get('x')!.has('0.1.0'), true);
  strictEqual(lockEntries('go.sum', 'example.com/m v1.0.0 h1:abc=\n')!.get('example.com/m')!.has('v1.0.0'), true);
  strictEqual(lockEntries('other.lock', ''), undefined);
});

test('workflow, compose and container changes name jobs, steps, services and instructions', () => {
  const workflow = (cmd: string) => `name: ci\njobs:\n  test:\n    steps:\n      - name: Install\n        run: npm ci\n      - name: Check\n        run: ${cmd}\n  lint:\n    steps:\n      - run: npm run lint\n`;
  deepStrictEqual(lines('.github/workflows/ci.yml', workflow('npm test'), workflow('npm run check')), ['Jobs changed: test', 'Steps of test changed: Check']);
  const compose = (image: string) => `services:\n  web:\n    image: ${image}\n  db:\n    image: pg\n`;
  deepStrictEqual(lines('docker-compose.yml', compose('a'), compose('b')), ['Services changed: web']);
  deepStrictEqual(lines('Dockerfile', 'FROM node:20\nRUN npm ci\n', 'FROM node:22\nRUN npm ci\n').map((line) => line.split(':')[0]), ['Added instruction', 'Removed instruction']);
});

test('data files list changed top-level keys and docs list changed headings', () => {
  deepStrictEqual(lines('d.json', '{"a":1,"b":2}', '{"a":1,"b":3,"c":4}'), ['Top-level keys added: c', 'Top-level keys changed: b']);
  deepStrictEqual(lines('d.yml', 'a: 1\nb:\n  x: 1\n', 'a: 1\nb:\n  x: 2\n'), ['Top-level keys changed: b']);
  const patch = '@@ -1,4 +1,4 @@\n # Title\n ## Setup\n-old\n+new\n';
  const docs = describeFileEffect(input('docs/a.md', '# Title\n## Setup\nold\n', '# Title\n## Setup\nnew\n', { hunks: parseHunks(patch) }))!;
  strictEqual(docs.summary, 'Documentation only; no runtime effect');
  deepStrictEqual(docs.lines.map((line) => line.text), ['Changed headings: Setup']);
});

test('generated files point at the changed source that produced them', () => {
  strictEqual(generatedFrom('package-lock.json', ['package.json', 'package-lock.json']), 'package.json');
  strictEqual(generatedFrom('src/__snapshots__/a.test.ts.snap', ['src/a.test.ts']), 'src/a.test.ts');
  strictEqual(generatedFrom('dist/app.min.js', ['dist/app.js']), 'dist/app.js');
  strictEqual(generatedFrom('package-lock.json', ['README.md']), undefined);
});

test('assets show size before and after', () => {
  deepStrictEqual(lines('logo.png', undefined, undefined, { sizes: { before: 100, after: 2048 } }), ['Size 100 B -> 2 KiB']);
});
