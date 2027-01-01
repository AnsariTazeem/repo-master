import test from 'node:test';
import assert from 'node:assert/strict';
import { mapFileSource, pinnedSourceUrl } from '../src/client/map-source.ts';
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
