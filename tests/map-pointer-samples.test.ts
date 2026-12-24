import { deepStrictEqual, strictEqual } from 'node:assert';
import test from 'node:test';
import { createPointerSamples } from '../src/client/map-pointer-samples.ts';

function setup() {
  let id = 0;
  const pending = new Map<number, () => void>(), seen: string[] = [];
  const samples = createPointerSamples<string>(cb => { pending.set(id, cb); return id++; }, n => { pending.delete(n); }, e => seen.push(e));
  const tick = () => { const callbacks = [...pending.values()]; pending.clear(); callbacks.forEach(cb => cb()); };
  return { ...samples, tick, pending, seen };
}

test('a quick sweep only inspects the last real pointer position', () => {
  const s = setup();
  s.move('file'); s.move('blank');
  strictEqual(s.pending.size, 1);
  s.tick(); s.tick();
  deepStrictEqual(s.seen, ['blank']);
});

test('camera changes and canceled gestures discard scheduled coordinates without synthesizing hover', () => {
  const s = setup();
  s.move('old projection');
  s.clear(); s.clear(); s.tick(); s.tick();
  deepStrictEqual(s.seen, []);
  strictEqual(s.pending.size, 0);
  s.move('new mouse position');
  s.tick();
  deepStrictEqual(s.seen, ['new mouse position']);
  strictEqual(s.pending.size, 0);
});
