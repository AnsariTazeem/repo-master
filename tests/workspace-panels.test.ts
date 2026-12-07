import { deepStrictEqual, strictEqual } from 'node:assert/strict';
import { test } from 'node:test';
import {
  buildExplorerRows,
  filterExplorerRows,
  filterMerges,
  nextTabIndex,
} from '../src/client/workspace-panels.ts';

const files = [
  { status: 'A', path: '.changeset/short-mice-cover.md' },
  { status: 'M', path: 'apps/meteor/client/views/room/hooks/useOpenRoom.ts' },
  { status: 'M', path: 'apps/meteor/client/views/room/providers/RoomProvider.tsx' },
] as const;

test('builds explorer rows in tree order with depths and statuses', () => {
  const rows = buildExplorerRows('Rocket.Chat', files);
  deepStrictEqual(
    rows.map(({ kind, path, label, depth, status }) => ({ kind, path, label, depth, status })),
    [
      { kind: 'directory', path: '.changeset', label: '.changeset', depth: 0, status: undefined },
      { kind: 'file', path: '.changeset/short-mice-cover.md', label: 'short-mice-cover.md', depth: 1, status: 'A' },
      { kind: 'directory', path: 'apps/meteor/client/views/room', label: 'apps/meteor/client/views/room', depth: 0, status: undefined },
      { kind: 'directory', path: 'apps/meteor/client/views/room/hooks', label: 'hooks', depth: 1, status: undefined },
      { kind: 'file', path: 'apps/meteor/client/views/room/hooks/useOpenRoom.ts', label: 'useOpenRoom.ts', depth: 2, status: 'M' },
      { kind: 'directory', path: 'apps/meteor/client/views/room/providers', label: 'providers', depth: 1, status: undefined },
      { kind: 'file', path: 'apps/meteor/client/views/room/providers/RoomProvider.tsx', label: 'RoomProvider.tsx', depth: 2, status: 'M' },
    ],
  );
});

test('lists every file, not only the map preview', () => {
  const many = Array.from({ length: 250 }, (_, index) => ({ status: 'M' as const, path: `src/f${String(index).padStart(3, '0')}.ts` }));
  strictEqual(buildExplorerRows('r', many).filter((row) => row.kind === 'file').length, 250);
});

test('filters explorer rows by path and keeps the folders of matches', () => {
  const rows = buildExplorerRows('Rocket.Chat', files);
  deepStrictEqual(
    filterExplorerRows(rows, ' PROVIDER ').map((row) => row.path),
    [
      'apps/meteor/client/views/room',
      'apps/meteor/client/views/room/providers',
      'apps/meteor/client/views/room/providers/RoomProvider.tsx',
    ],
  );
  strictEqual(filterExplorerRows(rows, '').length, rows.length);
  deepStrictEqual(filterExplorerRows(rows, 'nothing-matches'), []);
});

test('filters merges by number or revision prefix', () => {
  const merges = [
    { number: 40991, before: '73e12e1707ba', landed: '096b993ac674' },
    { number: 43647, before: 'aaaa', landed: '370295b5a1d4' },
  ];
  deepStrictEqual(filterMerges(merges, '#4099').map((merge) => merge.number), [40991]);
  deepStrictEqual(filterMerges(merges, '3702').map((merge) => merge.number), [43647]);
  deepStrictEqual(filterMerges(merges, '  ').length, 2);
  deepStrictEqual(filterMerges(merges, '99999'), []);
});

test('moves tab focus with arrow, Home and End keys', () => {
  strictEqual(nextTabIndex('ArrowRight', 0, 3), 1);
  strictEqual(nextTabIndex('ArrowRight', 2, 3), 0);
  strictEqual(nextTabIndex('ArrowLeft', 0, 3), 2);
  strictEqual(nextTabIndex('Home', 2, 3), 0);
  strictEqual(nextTabIndex('End', 0, 3), 2);
  strictEqual(nextTabIndex('a', 0, 3), undefined);
});
