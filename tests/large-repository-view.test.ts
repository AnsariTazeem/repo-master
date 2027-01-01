import { deepStrictEqual, strictEqual } from 'node:assert/strict';
import { test } from 'node:test';
import { insidePackage, largeRepositoryFiles, openedForMerge, packageLinks, usesPackageMap, type MapNode } from '../src/client/package-map.ts';
import { flattenTree, visibleRange, type LoadedLevel } from '../src/client/virtual-rows.ts';

test('only the rows in view, plus a margin, are rendered', () => {
  deepStrictEqual(visibleRange(0, 260, 26, 100_000), { start: 0, end: 18 });
  deepStrictEqual(visibleRange(26 * 5000, 260, 26, 100_000), { start: 4992, end: 5018 });
  deepStrictEqual(visibleRange(26 * 99_999, 260, 26, 100_000), { start: 99_991, end: 100_000 });
  deepStrictEqual(visibleRange(0, 260, 26, 0), { start: 0, end: 0 });
});

test('a folder tree flattens opened folders in order, with loading and next-page rows', () => {
  const entry = (path: string, kind: 'directory' | 'file' = 'file') => ({ name: path.split('/').pop()!, path, kind, fileCount: 1 });
  const levels = new Map<string, LoadedLevel>([
    ['', { entries: [entry('a', 'directory'), entry('b', 'directory'), entry('c.ts')], nextOffset: 3, omitted: 7 }],
    ['a', { entries: [entry('a/x.ts')], omitted: 0 }],
  ]);
  const rows = flattenTree(levels, new Set(['a', 'b']));
  deepStrictEqual(
    rows.map((row) => (row.kind === 'entry' ? `${row.depth}:${row.entry.path}${row.expanded ? '+' : ''}` : `${row.depth}:${row.kind}:${row.directory}`)),
    ['0:a+', '1:a/x.ts', '0:b+', '1:loading:b', '0:c.ts', '0:more:'],
  );
  deepStrictEqual(rows.filter((row) => row.kind === 'more'), [{ kind: 'more', directory: '', depth: 0, offset: 3, omitted: 7 }]);
});

test('large repositories open on the package map, and a merge opens only its changed packages', () => {
  strictEqual(usesPackageMap({ totalFiles: largeRepositoryFiles - 1 }), false);
  strictEqual(usesPackageMap({ totalFiles: 120_000 }), true);
  const nodes: MapNode[] = [
    { id: 'packages/a', label: '@x/a', kind: 'package', fileCount: 10, role: 'changed', highlighted: true, changedFiles: 2 },
    { id: 'packages/b', label: '@x/b', kind: 'package', fileCount: 5, role: 'dependent', highlighted: true },
    { id: 'packages/c', label: '@x/c', kind: 'package', fileCount: 5 },
  ];
  deepStrictEqual(openedForMerge(nodes), ['packages/a']);
  const edges = [{ from: 'packages/b', to: 'packages/a', weight: 1 }, { from: 'packages/a', to: 'packages/c', weight: 3 }];
  deepStrictEqual(packageLinks({ nodes, edges }, 'packages/a'), { uses: ['@x/c'], usedBy: ['@x/b'] });
  const grouped: MapNode = { id: '\0others', label: '100 more packages', kind: 'aggregate', fileCount: 500, packages: 100 };
  deepStrictEqual(packageLinks({
    nodes: [...nodes, grouped],
    edges: [{ from: 'packages/a', to: grouped.id, weight: 1 }, { from: grouped.id, to: 'packages/a', weight: 1 }],
  }, 'packages/a'), { uses: ['one or more grouped packages'], usedBy: ['one or more grouped packages'] });
  strictEqual(insidePackage('packages/a', 'packages/a/src/x.ts'), 'src/x.ts');
});
