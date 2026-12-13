import { deepStrictEqual, strictEqual } from 'node:assert/strict';
import { test } from 'node:test';
import { highlightLine, syntaxLanguage } from '../src/client/syntax.ts';

const kinds = (language: Parameters<typeof highlightLine>[0], text: string) =>
  highlightLine(language, text).filter((segment) => segment.kind).map((segment) => `${segment.kind}:${segment.text}`);

test('picks a highlighting language from the path, and none for other files', () => {
  deepStrictEqual(['a.css', 'a.scss', 'p.html', 'A.vue', 'a.json', 'c.yml', 'r.md', 'Cargo.toml'].map(syntaxLanguage), ['css', 'css', 'html', 'html', 'json', 'yaml', 'markdown', 'yaml']);
  strictEqual(syntaxLanguage('a.ts'), undefined);
  strictEqual(syntaxLanguage('Makefile'), undefined);
});

test('classifies stylesheet, page, JSON, YAML and Markdown tokens', () => {
  deepStrictEqual(kinds('css', '  color: #fff; /* note */'), ['key:color', 'number:#fff', 'comment:/* note */']);
  deepStrictEqual(kinds('html', '<a href="x.html">'), ['tag:<a', 'attribute:href', 'string:"x.html"']);
  deepStrictEqual(kinds('json', '  "a": [1, true],'), ['key:"a"', 'number:1', 'keyword:true']);
  deepStrictEqual(kinds('yaml', 'name: "ci" # c'), ['key:name', 'string:"ci"', 'comment:# c']);
  deepStrictEqual(kinds('markdown', '## Title'), ['heading:## Title']);
});

test('highlighted segments rebuild the original line', () => {
  const line = '  "k": "v\\"q", // x';
  strictEqual(highlightLine('json', line).map((segment) => segment.text).join(''), line);
});
