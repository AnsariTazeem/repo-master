import assert from 'node:assert/strict';
import test from 'node:test';
import { MapHoverMotion } from '../src/client/map-hover-motion.ts';

test('hover reaches full emphasis once and returns to idle without a held-pointer pulse', () => {
  const motion = new MapHoverMotion();
  assert.equal(motion.update(4, 0, false), true);
  assert.equal(motion.update(4, 60, false), true);
  assert.ok(motion.weight(4) > 0.5 && motion.weight(4) < 1);
  assert.equal(motion.update(4, 120, false), false);
  assert.equal(motion.weight(4), 1);
  assert.equal(motion.update(4, 12000, false), false);
  assert.equal(motion.update(undefined, 12001, false), true);
  assert.equal(motion.update(undefined, 12100, false), false);
  assert.equal(motion.weight(4), 0);
});

test('switches and reversals start from the current value, not from zero', () => {
  const motion = new MapHoverMotion();
  motion.update(0, 0, false); motion.update(0, 55, false);
  const first = motion.weight(0);
  motion.update(1, 55, false);
  assert.equal(motion.weight(0), first);
  assert.equal(motion.weight(1), 0);
  motion.update(1, 80, false);
  const returning = motion.weight(0);
  assert.ok(returning > 0 && returning < first && motion.weight(1) > 0);
  motion.update(0, 80, false);
  assert.equal(motion.weight(0), returning);
  assert.equal(motion.update(0, 300, false), false);
  assert.equal(motion.weight(0), 1);
  assert.equal(motion.weight(1), 0);
});

test('reduced motion snaps hover, eliminates trailing marks, and never asks for more frames', () => {
  const motion = new MapHoverMotion();
  motion.update(3, 0, false); motion.update(4, 50, false);
  assert.equal(motion.update(4, 52, true), false);
  assert.equal(motion.weight(3), 0);
  assert.equal(motion.weight(4), 1);
  assert.equal(motion.update(undefined, 53, true), false);
  assert.equal(motion.weight(4), 0);
});
