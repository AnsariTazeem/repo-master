import { deepStrictEqual, strictEqual } from 'node:assert/strict';
import { test } from 'node:test';
import { buildGraph, type InputFile } from '../src/server/indexing/build-graph.ts';
import { componentScript, markupReferences, stylesheetReferences } from '../src/server/indexing/references.ts';

const files: Record<string, string> = {
  'src/Card.tsx': `import './card.css';
import data from './data.json';
const legacy = require('./legacy.json');
export const icon = new URL('./icon.svg', import.meta.url);
export const Card = () => data;
`,
  'src/card.css': `@import './base.css';
@use 'vars';
.card { background: url(./bg.png); color: red; }
.remote { background: url(https://example.com/a.png); }
`,
  'src/_vars.scss': '$gap: 4px;\n',
  'src/base.css': 'body { margin: 0; }\n',
  'src/bg.png': '',
  'src/data.json': '{}',
  'src/legacy.json': '{}',
  'src/icon.svg': '<svg/>',
  'web/index.html': `<!-- <script src="./gone.js"></script> -->
<html><head><link rel="stylesheet" href="../src/card.css"></head>
<body><img src="./logo.png"><script src="./main.js"></script><a href="./about.html">About</a></body></html>
`,
  'web/about.html': '<p>about</p>',
  'web/logo.png': '',
  'web/main.js': 'export {};\n',
  'app/Page.vue': `<template><img src="./pic.png"></template>
<script lang="ts">
import Card from '../src/Card.tsx';
export default { Card };
</script>
`,
  'app/pic.png': '',
};

const graph = () => {
  const input: InputFile[] = Object.entries(files).map(([path, text]) => ({ path, text }));
  return buildGraph(input, Object.keys(files));
};
const edges = (kind: string) =>
  graph()
    .edges.filter((edge) => edge.kind === kind)
    .map((edge) => `${edge.source}>${edge.target}@${edge.path}:${edge.span.startLine}`)
    .sort();

test('JavaScript references to non-code files become file edges with their source line', () => {
  deepStrictEqual(edges('imports').filter((edge) => edge.startsWith('file:src/Card.tsx')), [
    'file:src/Card.tsx>file:src/card.css@src/Card.tsx:1',
    'file:src/Card.tsx>file:src/data.json@src/Card.tsx:2',
  ]);
  deepStrictEqual(edges('requires'), ['symbol:src/Card.tsx#legacy>file:src/legacy.json@src/Card.tsx:3']);
  deepStrictEqual(edges('asset-urls'), ['symbol:src/Card.tsx#icon>file:src/icon.svg@src/Card.tsx:4']);
});

test('stylesheet imports, partials and local urls resolve; remote urls do not', () => {
  deepStrictEqual(edges('css-imports'), ['file:src/card.css>file:src/_vars.scss@src/card.css:2', 'file:src/card.css>file:src/base.css@src/card.css:1']);
  deepStrictEqual(edges('css-urls'), ['file:src/card.css>file:src/bg.png@src/card.css:3']);
});

test('pages reference their scripts, styles, images and linked pages, ignoring comments', () => {
  deepStrictEqual(edges('html-scripts'), ['file:web/index.html>file:web/main.js@web/index.html:3']);
  deepStrictEqual(edges('html-styles'), ['file:web/index.html>file:src/card.css@web/index.html:2']);
  deepStrictEqual(edges('html-assets').filter((edge) => edge.startsWith('file:web/')), ['file:web/index.html>file:web/logo.png@web/index.html:3']);
  deepStrictEqual(edges('html-links'), ['file:web/index.html>file:web/about.html@web/index.html:3']);
});

test('component script blocks are parsed and template references stay at file level', () => {
  deepStrictEqual(edges('imports').filter((edge) => edge.startsWith('file:app/Page.vue')), ['file:app/Page.vue>file:src/Card.tsx@app/Page.vue:3']);
  deepStrictEqual(edges('html-assets').filter((edge) => edge.startsWith('file:app/Page.vue')), ['file:app/Page.vue>file:app/pic.png@app/Page.vue:1']);
});

test('reference scanners keep line numbers and skip packages and urls', () => {
  strictEqual(stylesheetReferences('/* @import "a.css"; */\n@import "b.css";').length, 1);
  strictEqual(stylesheetReferences('@import "~pkg/x.css"; @use "sass:math";').length, 0);
  strictEqual(markupReferences('<script src="https://cdn/x.js"></script><img src="data:image/png;base64,AAA">').length, 0);
  strictEqual(componentScript('<template/>\n<script>\nimport a from "./a";\n</script>')?.split('\n')[2], 'import a from "./a";');
});
