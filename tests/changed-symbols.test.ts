import { deepStrictEqual, strictEqual } from 'node:assert/strict';
import { test } from 'node:test';
import { parseHunks } from '../src/server/merges/file-patch.ts';
import { mapHunksToSymbols } from '../src/server/analysis/impact/changed-symbols.ts';
import type { GraphNode } from '../src/server/indexing/types.ts';

const symbol = (name: string, startLine: number, endLine: number): GraphNode => ({
  id: `symbol:a.ts#${name}`,
  kind: 'function',
  name,
  path: 'a.ts',
  language: 'typescript',
  exported: true,
  exportNames: [name],
  span: { startLine, startColumn: 1, endLine, endColumn: 2, startOffset: 0, endOffset: 1 },
});
const file: GraphNode = { id: 'file:a.ts', kind: 'file', name: 'a.ts', path: 'a.ts', language: 'typescript', exported: false, exportNames: [] };

const names = (mapped: ReturnType<typeof mapHunksToSymbols>) => mapped.symbols.map((entry) => `${entry.side}:${entry.node.name}`);

test('added lines map to landed symbols and the file node is never a seed', () => {
  const hunks = parseHunks('@@ -4,0 +5,2 @@\n+one\n+two\n');
  const mapped = mapHunksToSymbols(hunks, { after: [file, symbol('alpha', 1, 3), symbol('beta', 5, 9)], before: [] });
  deepStrictEqual(names(mapped), ['after:beta']);
  deepStrictEqual(mapped.unassigned, []);
  deepStrictEqual(mapped.symbols[0].lines, { after: 5 });
  deepStrictEqual(mapped.symbols[0].hunks, [{ oldStart: 4, oldLines: 0, newStart: 5, newLines: 2 }]);
});

test('removed lines use the before revision and keep a symbol that still exists on the landed side', () => {
  const hunks = parseHunks('@@ -2,2 +2,0 @@\n-gone\n-gone\n@@ -12 +10 @@\n-old\n+new\n');
  const before = [symbol('kept', 1, 4), symbol('removed', 10, 14)];
  const after = [symbol('kept', 1, 2), symbol('added', 10, 12)];
  const mapped = mapHunksToSymbols(hunks, { after, before });
  deepStrictEqual(names(mapped), ['after:added', 'after:kept', 'before:removed']);

  deepStrictEqual(mapped.symbols.map((item) => item.lines), [{ after: 10 }, { before: 2 }, { before: 12 }]);

  const removedOnly = mapHunksToSymbols(parseHunks('@@ -12 +9,0 @@\n-old\n'), { after: [symbol('other', 1, 2)], before });
  deepStrictEqual(names(removedOnly), ['before:removed']);
});

test('changed lines outside every symbol stay file-level', () => {
  const hunks = parseHunks('@@ -1 +1 @@\n-import a\n+import b\n@@ -7 +7 @@\n-x\n+y\n');
  const mapped = mapHunksToSymbols(hunks, { after: [symbol('alpha', 5, 9)], before: [symbol('alpha', 5, 9)] });
  deepStrictEqual(names(mapped), ['after:alpha']);
  deepStrictEqual(mapped.unassignedLines, { before: 1, after: 1 });
  strictEqual(mapped.unassigned.length, 1);
  strictEqual(mapped.unassigned[0].newStart, 1);
});

test('source links use edited lines inside each symbol, never shared patch context', () => {
  const hunks = parseHunks('@@ -1,5 +1,5 @@\n context\n-old first\n+new first\n context\n-old second\n+new second\n context\n');
  const both = [symbol('one', 1, 2), symbol('two', 4, 5)];
  const mapped = mapHunksToSymbols(hunks, { after: both, before: both });
  deepStrictEqual(mapped.symbols.map(({ lines }) => lines), [{ before: 2, after: 2 }, { before: 4, after: 4 }]);
  deepStrictEqual(mapped.unassignedLines, {});
});
