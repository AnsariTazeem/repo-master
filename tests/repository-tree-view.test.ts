import { deepStrictEqual, strictEqual } from 'node:assert/strict';
import { test } from 'node:test';
import type { ChangedPath } from '../src/server/git/landed-changes.ts';
import { blockWeight, breadcrumbs, changeDescription, changeMarker, countChanges, formatBytes } from '../src/client/repository-tree.ts';

const files: ChangedPath[] = [
  { status: 'A', path: '.changeset/short-mice-cover.md' },
  { status: 'M', path: 'apps/meteor/client/useOpenRoom.ts' },
  { status: 'M', path: 'apps/meteor/client/RoomProvider.tsx' },
  { status: 'D', path: 'apps/old.ts' },
  { status: 'M', path: 'apps2/other.ts' },
];

test('counts changed files below a directory by status', () => {
  deepStrictEqual(countChanges(files, 'apps'), { M: 2, D: 1 });
  deepStrictEqual(countChanges(files, 'apps/meteor'), { M: 2 });
  deepStrictEqual(countChanges(files, 'packages'), {});
  deepStrictEqual(countChanges(files, ''), { A: 1, M: 3, D: 1 });
});

test('describes change counts for the marker and for assistive technology', () => {
  strictEqual(changeMarker({ M: 2, A: 1 }), 'A 1 · M 2');
  strictEqual(changeDescription({ M: 2, A: 1 }), '1 added, 2 modified');
  strictEqual(changeMarker({}), '');
});

test('block weight grows with file count and stays between 1 and 5', () => {
  strictEqual(blockWeight(100, 100), 5);
  strictEqual(blockWeight(0, 100), 1);
  strictEqual(blockWeight(5, 0), 1);
  strictEqual(blockWeight(400, 100), 5);
  strictEqual(blockWeight(25, 100) < blockWeight(50, 100), true);
});

test('breadcrumbs lead from the repository to the current directory', () => {
  deepStrictEqual(breadcrumbs('widgets', ''), [{ label: 'widgets', path: '' }]);
  deepStrictEqual(breadcrumbs('widgets', 'apps/meteor'), [
    { label: 'widgets', path: '' },
    { label: 'apps', path: 'apps' },
    { label: 'meteor', path: 'apps/meteor' },
  ]);
});

test('formats sizes', () => {
  strictEqual(formatBytes(12), '12 B');
  strictEqual(formatBytes(2048), '2.0 KB');
  strictEqual(formatBytes(3 * 1024 * 1024), '3.0 MB');
});
