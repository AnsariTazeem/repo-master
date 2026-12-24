import test from 'node:test';
import assert from 'node:assert/strict';
import { mapFileSource } from '../src/client/map-source.ts';
const merge = { before:'before', landed:'landed', basis:'merge-commit' as const };
test('neutral, changed, removed and projected source paths use distinct revision semantics', () => {
  assert.deepEqual(mapFileSource('now','other',merge), { label:'Branch head', revision:'now' });
  assert.deepEqual(mapFileSource('now','deleted',merge,'D'), { label:'Before merge', revision:'before' });
  assert.deepEqual(mapFileSource('now','changed',merge,'M'), { label:'Landed revision', revision:'landed' });
  assert.deepEqual(mapFileSource('now','impacted',merge), { label:'PR source evidence', revision:undefined });
  assert.deepEqual(mapFileSource('now','added',{...merge,basis:'submitted-patch'},'A'), { label:'Submitted head', revision:'landed' });
  assert.deepEqual(mapFileSource('now','deleted',{...merge,basis:'submitted-patch'},'D'), { label:'Submitted base', revision:'before' });
});
