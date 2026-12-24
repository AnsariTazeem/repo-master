import { deepStrictEqual, equal, ok } from 'node:assert/strict';
import { test } from 'node:test';
import { mapHoverText, visibleFolderFileCounts } from '../src/client/map-hover.ts';
import { labelPlacement, pickNode } from '../src/client/node-pick.ts';

test('folder hover counts only visible descendant files, without conflating similarly named paths', () => {
  const counts = visibleFolderFileCounts([
    { kind: 'directory', path: 'src/empty' }, { kind: 'file', path: 'src/io/read.ts' },
    { kind: 'file', path: 'src-old/read.ts' }, { kind: 'file', path: 'README' },
  ]);
  deepStrictEqual([...counts], [['src/io', 1], ['src', 1], ['src-old', 1]]);
  deepStrictEqual(mapHoverText({ kind: 'directory', path: 'src/io', label: 'io', status: 'other' }, counts),
    { name: 'io', path: 'src/io', detail: 'Folder · 1 file shown' });
  equal(mapHoverText({ kind: 'directory', path: 'src/empty', label: 'empty', status: 'other' }, counts).detail,
    'Folder · 0 files shown');
  deepStrictEqual(mapHoverText({ kind: 'file', path: 'README', label: 'README', status: 'other' }, counts),
    { name: 'README', path: '', detail: 'File' });
});

test('touch picking has room around small markers and tooltip geometry stays within a short canvas', () => {
  const marker = [{ index: 1, x: 4, y: 4, radius: 1, depth: 12 }];
  equal(pickNode({ x: 17, y: 4 }, marker), undefined);
  equal(pickNode({ x: 17, y: 4 }, marker, 14), 1);
  for (const [x,y] of [[0,0],[0,140],[280,0],[280,140]]) {
    const { left,top } = labelPlacement({ x,y,radius: 4 }, { width: 160, height: 46 }, { width: 280,height: 140 });
    ok(left >= 4 && top >= 4 && left + 160 <= 276 && top + 46 <= 136);
  }
});
