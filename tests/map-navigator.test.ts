import assert from 'node:assert/strict';
import test from 'node:test';
import { findMapEntries, withinFolder } from '../src/client/map-navigator.ts';
const rows = [
  ['src','directory'], ['src/app','directory'], ['src/api.ts','file'], ['src/app/api.ts','file'],
  ['src-alt/api.ts','file'], ['README.md','file'], ['other','directory'],
].map(([path,kind]) => ({ id: kind+':'+path, path, kind: kind as 'directory'|'file', label: path.split('/').at(-1)! }));
const visible = new Set(rows.filter(n => n.path !== 'other').map(n=>n.id));
test('folder focus matches segments and never a similarly named sibling', () => {
  assert.equal(withinFolder('src-alt/api.ts','src'),false);
  assert.deepEqual(findMapEntries(rows, visible, 'src', '').rows.map(n=>n.path), ['src/app','src/api.ts']);
});
test('map search bounds results and accurately reports total without exposing hidden nodes', () => {
  assert.equal(findMapEntries(rows, visible, '', 'other').total,0);
  const result=findMapEntries(rows, visible, 'src', 'apI', 1);
  assert.equal(result.total,2); assert.equal(result.rows.length,1);
  assert.deepEqual(findMapEntries(rows, visible, '', '').rows.map(n=>n.path), ['src','README.md']);
});
