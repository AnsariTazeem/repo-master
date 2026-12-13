import { strictEqual } from 'node:assert/strict';
import { test } from 'node:test';
import { fileKind, isCodeKind, isReferenceSource, type FileKind } from '../src/server/indexing/index.ts';

const expectations: Array<[FileKind, string[]]> = [
  ['code-indexed', ['src/a.ts', 'web/app.jsx', 'pkg/main.go', 'lib/tool.py', 'src/lib.rs', 'app/Main.java', 'vite.config.ts', 'src/a.test.ts']],
  ['code-other', ['lib/a.rb', 'Program.cs', 'src/main.c', 'src/main.cpp', 'app/index.php', 'App.kt', 'a.swift', 'a.scala', 'scripts/run.sh', 'db/schema.sql']],
  ['markup', ['public/index.html', 'src/App.vue', 'src/Page.svelte']],
  ['style', ['a.css', 'styles/_vars.scss', 'a.sass', 'a.less']],
  ['data', ['package.json', 'tsconfig.json', 'a.jsonc', 'config.yml', 'deploy/values.yaml', 'Cargo.toml', 'a.xml', 'setup.ini', '.env.example', 'Dockerfile', 'Makefile', '.github/workflows/ci.yml', '.gitignore', 'tests/data.json']],
  ['docs', ['README.md', 'docs/guide.md', 'a.mdx', 'a.rst', 'notes.txt', 'CHANGELOG', '.changeset/short-mice.md']],
  ['assets', ['logo.png', 'docs/images/flow.png', 'public/font.woff2', 'a.jpg', 'icon.svg', 'clip.mp4']],
  ['generated', ['package-lock.json', 'yarn.lock', 'go.sum', 'a.min.js', 'a.min.css', 'a.js.map', 'src/__snapshots__/a.snap', 'dist/app.js', 'api/types.pb.go']],
];

for (const [kind, paths] of expectations) {
  test(`classifies ${kind} files`, () => {
    for (const path of paths) strictEqual(fileKind(path), kind, path);
  });
}

test('only the two code kinds have symbols to cover', () => {
  strictEqual(isCodeKind('code-indexed'), true);
  strictEqual(isCodeKind('code-other'), true);
  for (const kind of ['markup', 'style', 'data', 'docs', 'assets', 'generated'] as const) strictEqual(isCodeKind(kind), false, kind);
});

test('reference sources are stylesheets, HTML and component files', () => {
  for (const path of ['a.css', 'a.scss', 'index.html', 'A.vue', 'A.svelte']) strictEqual(isReferenceSource(path), true, path);
  for (const path of ['a.ts', 'a.json', 'a.md', 'a.png']) strictEqual(isReferenceSource(path), false, path);
});
