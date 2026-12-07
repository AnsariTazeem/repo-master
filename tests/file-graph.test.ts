import { deepStrictEqual, strictEqual } from 'node:assert/strict';
import { test } from 'node:test';
import type { ChangedPath } from '../src/server/git/landed-changes.ts';
import { buildFileGraph, fileGraphNodeX, fileGraphPreviewLimit, fileGraphWidth } from '../src/client/file-graph.ts';

const summary = (graph: ReturnType<typeof buildFileGraph>) =>
  graph.nodes
    .map(({ id, label, parent, status, column, row }) => ({ id, label, parent, status, column, row }))
    .sort((left, right) => left.row - right.row || left.column - right.column);

test('groups the Rocket.Chat #40991 inventory by directory and keeps every file status', () => {
  const graph = buildFileGraph('Rocket.Chat', [
    { status: 'A', path: '.changeset/short-mice-cover.md' },
    { status: 'M', path: 'apps/meteor/client/views/room/hooks/useOpenRoom.ts' },
    { status: 'M', path: 'apps/meteor/client/views/room/providers/RoomProvider.tsx' },
  ]);

  deepStrictEqual(summary(graph), [
    { id: 'directory:', label: 'Rocket.Chat', parent: undefined, status: undefined, column: 0, row: 0 },
    { id: 'directory:.changeset', label: '.changeset', parent: 'directory:', status: undefined, column: 1, row: 1 },
    { id: 'file:.changeset/short-mice-cover.md', label: 'short-mice-cover.md', parent: 'directory:.changeset', status: 'A', column: 2, row: 2 },
    { id: 'directory:apps/meteor/client/views/room', label: 'apps/meteor/client/views/room', parent: 'directory:', status: undefined, column: 1, row: 3 },
    { id: 'directory:apps/meteor/client/views/room/hooks', label: 'hooks', parent: 'directory:apps/meteor/client/views/room', status: undefined, column: 2, row: 4 },
    { id: 'file:apps/meteor/client/views/room/hooks/useOpenRoom.ts', label: 'useOpenRoom.ts', parent: 'directory:apps/meteor/client/views/room/hooks', status: 'M', column: 3, row: 5 },
    { id: 'directory:apps/meteor/client/views/room/providers', label: 'providers', parent: 'directory:apps/meteor/client/views/room', status: undefined, column: 2, row: 6 },
    { id: 'file:apps/meteor/client/views/room/providers/RoomProvider.tsx', label: 'RoomProvider.tsx', parent: 'directory:apps/meteor/client/views/room/providers', status: 'M', column: 3, row: 7 },
  ]);
  strictEqual(graph.edges.length, graph.nodes.length - 1);
  deepStrictEqual(graph.counts, { A: 1, D: 0, M: 2, T: 0 });
  strictEqual(graph.rows, 8);
  strictEqual(graph.columns, 4);
});

test('derives only containment edges and handles root files and type changes', () => {
  const graph = buildFileGraph('widgets', [
    { status: 'D', path: 'docs' },
    { status: 'A', path: 'docs/index.md' },
    { status: 'T', path: 'README.md' },
  ]);
  const ids = new Set(graph.nodes.map((node) => node.id));

  strictEqual(ids.size, graph.nodes.length);
  for (const edge of graph.edges) {
    strictEqual(ids.has(edge.from) && ids.has(edge.to), true);
    strictEqual(graph.nodes.find((node) => node.id === edge.to)?.parent, edge.from);
  }
  deepStrictEqual(
    graph.nodes.filter((node) => node.kind === 'file').map(({ path, status, parent }) => ({ path, status, parent })),
    [
      { path: 'docs/index.md', status: 'A', parent: 'directory:docs' },
      { path: 'README.md', status: 'T', parent: 'directory:' },
      { path: 'docs', status: 'D', parent: 'directory:' },
    ],
  );
  deepStrictEqual(graph.counts, { A: 1, D: 1, M: 0, T: 1 });
});

test('returns a lone root for an empty inventory', () => {
  const graph = buildFileGraph('widgets', []);
  deepStrictEqual(graph.nodes, [{ id: 'directory:', kind: 'root', path: '', label: 'widgets', parent: undefined, column: 0, row: 0 }]);
  deepStrictEqual(graph.edges, []);
  strictEqual(graph.rows, 1);
});

test('bounds the graph for a very wide merge and keeps full-inventory counts', () => {
  const statuses = ['A', 'M', 'D', 'T'] as const;
  const files: ChangedPath[] = Array.from({ length: 150_000 }, (_, index) => ({
    status: statuses[index % 4],
    path: `packages/pkg-${String(index % 50).padStart(2, '0')}/src/file-${String(index).padStart(6, '0')}.ts`,
  }));
  const graph = buildFileGraph('wide', [...files].reverse());
  const shown = graph.nodes.filter((node) => node.kind === 'file');

  strictEqual(graph.totalFiles, 150_000);
  strictEqual(graph.shownFiles, fileGraphPreviewLimit);
  strictEqual(shown.length, fileGraphPreviewLimit);
  strictEqual(graph.nodes.length <= 4 * fileGraphPreviewLimit + 1, true);
  deepStrictEqual(graph.counts, { A: 37_500, D: 37_500, M: 37_500, T: 37_500 });
  deepStrictEqual(
    shown.map((node) => node.path),
    files.map((file) => file.path).sort().slice(0, fileGraphPreviewLimit),
  );
  strictEqual(Number.isFinite(fileGraphWidth(graph.nodes)), true);
});

test('measures the canvas width without spreading the node list', () => {
  function* nodes() {
    for (let index = 0; index < 500_000; index += 1) yield { column: index % 7, label: 'x'.repeat(index % 40) };
    yield { column: 3, label: 'x'.repeat(120) };
  }
  strictEqual(fileGraphWidth(nodes()), fileGraphNodeX(3) + 16 + 120 * 7.4 + 14);
  strictEqual(fileGraphWidth([]), 28);
});

test('draws every file when the inventory fits the preview', () => {
  const graph = buildFileGraph('widgets', [{ status: 'M', path: 'b.ts' }, { status: 'A', path: 'a.ts' }], 2);
  strictEqual(graph.shownFiles, 2);
  strictEqual(graph.totalFiles, 2);
});

test('selection resolves only for the same merge scope and a path in the inventory', async () => {
  const { fileSelectionScope, isSelectKey, resolveSelectedPath } = await import('../src/client/file-graph.ts');
  const files = [{ path: 'apps/meteor/client/views/room/hooks/useOpenRoom.ts' }];
  const scope = fileSelectionScope('RocketChat/Rocket.Chat', 40991);
  const selection = { scope, path: files[0].path };

  strictEqual(resolveSelectedPath(selection, scope, files), files[0].path);
  strictEqual(resolveSelectedPath(selection, fileSelectionScope('RocketChat/Rocket.Chat', 1), files), undefined);
  strictEqual(resolveSelectedPath(selection, fileSelectionScope('other/repo', 40991), files), undefined);
  strictEqual(resolveSelectedPath(selection, scope, undefined), undefined);
  strictEqual(resolveSelectedPath(selection, scope, [{ path: 'README.md' }]), undefined);
  strictEqual(resolveSelectedPath(undefined, scope, files), undefined);
  strictEqual(isSelectKey('Enter') && isSelectKey(' '), true);
  strictEqual(isSelectKey('a'), false);
});

test('a selection is cleared when the merge or repository changes and does not return', async () => {
  const { fileSelectionScope, keepSelectionInScope } = await import('../src/client/file-graph.ts');
  const scope = fileSelectionScope('RocketChat/Rocket.Chat', 40991);
  const selection = { scope, path: 'a.ts' };
  strictEqual(keepSelectionInScope(selection, scope), selection);
  let state: typeof selection | undefined = selection;
  for (const next of [
    fileSelectionScope('RocketChat/Rocket.Chat', 99999),
    fileSelectionScope('other/repo', 40991),
  ]) {
    state = keepSelectionInScope(state, next);
    strictEqual(state, undefined);
    state = keepSelectionInScope(state, scope);
    strictEqual(state, undefined);
  }
});

test('scrolls only the row for the selected path into view', async () => {
  const { scrollRowIntoView } = await import('../src/client/file-graph.ts');
  const calls: string[] = [];
  const row = (path: string) => ({ dataset: { path }, scrollIntoView: () => void calls.push(path) });
  strictEqual(scrollRowIntoView([row('a.ts'), row('b.ts')], 'b.ts'), true);
  deepStrictEqual(calls, ['b.ts']);
  strictEqual(scrollRowIntoView([row('a.ts')], 'missing.ts'), false);
  strictEqual(scrollRowIntoView([row('a.ts')], undefined), false);
  deepStrictEqual(calls, ['b.ts']);
});
