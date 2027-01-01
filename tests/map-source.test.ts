import test from 'node:test';
import assert from 'node:assert/strict';
import { mapFileSource, pinnedSourceUrl, recordedMapLineCounts } from '../src/client/map-source.ts';
import type { MergeInventory } from '../src/client/api.ts';
import type { ChangedPath } from '../src/server/git/landed-changes.ts';
const merge = { before:'before', landed:'landed', basis:'merge-commit' as const };
test('neutral, changed, removed and projected source paths use distinct revision semantics', () => {
  assert.deepEqual(mapFileSource('now','other'), { label:'Recorded revision', revision:'now' });
  assert.deepEqual(mapFileSource('now','other',merge), { label:'Recorded revision', revision:'now' });
  assert.deepEqual(mapFileSource('now','deleted',merge,'D'), { label:'Before merge', revision:'before' });
  assert.deepEqual(mapFileSource('now','changed',merge,'M'), { label:'Landed revision', revision:'landed' });
  assert.deepEqual(mapFileSource('now','impacted',merge), { label:'PR source evidence', revision:undefined });
  assert.deepEqual(mapFileSource('now','added',{...merge,basis:'submitted-patch'},'A'), { label:'Submitted head', revision:'landed' });
  assert.deepEqual(mapFileSource('now','deleted',{...merge,basis:'submitted-patch'},'D'), { label:'Submitted base', revision:'before' });
});

test('source links retain exact full revisions and encode path components', () => {
  const repository = { owner: 'acme', name: 'app' };
  for (const pin of ['a'.repeat(40), 'b'.repeat(64)]) {
    assert.equal(pinnedSourceUrl(repository, pin, 'src/space and #hash.ts'),
      'https://github.com/acme/app/blob/' + pin + '/src/space%20and%20%23hash.ts');
  }
  assert.equal(pinnedSourceUrl(repository, 'main', 'src/file.ts'), undefined);
  assert.equal(pinnedSourceUrl(repository, 'a'.repeat(40), ''), undefined);
});

test('the map reuses only positive own counts from the selected exact comparison', () => {
  const comparison = { before: 'a'.repeat(40), landed: 'b'.repeat(40) };
  const selected = { ...comparison, number: 7, status: 'ready' as const };
  const file = { path: 'src/file.ts', status: 'M' as const };
  const inventory: Extract<MergeInventory, { state: 'available' }> = {
    state: 'available', repository: 'acme/app', merge: 7, comparison, files: [file],
    lineCounts: { [file.path]: { added: 2, removed: 1 } },
  };
  const read = (value = inventory, change: ChangedPath = file) => recordedMapLineCounts(value, 'acme/app', selected, change);
  assert.deepEqual(read(), { added: 2, removed: 1 });
  for (const [status, counts] of [
    ['A', { added: 3, removed: 0 }], ['D', { added: 0, removed: 2 }],
  ] as const) {
    const change = { ...file, status };
    assert.deepEqual(read({ ...inventory, files: [change], lineCounts: { [file.path]: counts } }, change), counts);
  }
  assert.equal(read({ ...inventory, lineCounts: undefined }), undefined);
  assert.equal(read({ ...inventory, lineCounts: { 'src/another.ts': { added: 2, removed: 1 } } }), undefined);
  assert.equal(read({ ...inventory, lineCounts: Object.create(inventory.lineCounts!) }), undefined);
  const typeChange = { ...file, status: 'T' as const };
  assert.equal(read({ ...inventory, files: [typeChange] }, typeChange), undefined);
  for (const counts of [
    { added: 0, removed: 0 }, { added: -1, removed: 2 }, { added: 1.5, removed: 1 },
    { added: Infinity, removed: 1 }, { added: NaN, removed: 1 }, { added: Number.MAX_SAFE_INTEGER, removed: 1 },
  ]) assert.equal(read({ ...inventory, lineCounts: { [file.path]: counts } }), undefined);
  assert.equal(read({ ...inventory, repository: 'acme/other' }), undefined);
  assert.equal(read({ ...inventory, merge: 8 }), undefined);
  assert.equal(read({ ...inventory, comparison: { ...comparison, landed: 'c'.repeat(40) } }), undefined);
  assert.equal(recordedMapLineCounts(inventory, 'acme/app', { ...selected, status: 'partial' }, file), undefined);
  assert.equal(recordedMapLineCounts(inventory, 'acme/app', { ...selected, basis: 'submitted-patch' }, file), undefined);
  assert.equal(recordedMapLineCounts(undefined, 'acme/app', selected, file), undefined);
});
