import test from 'node:test';
import assert from 'node:assert/strict';
import { spatialEdgeColor, spatialInk, spatialNodeColor, spatialNodeScale } from '../src/client/map-spatial-material.ts';
import type { NodeStatus } from '../src/client/graph-3d.ts';

const statuses: NodeStatus[] = ['changed', 'added', 'deleted', 'impacted', 'other'];
const luminance = (hex: string) => {
  const linear = [1, 3, 5].map(i => {
    const c = parseInt(hex.slice(i, i + 2), 16) / 255;
    return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  });
  return linear[0] * 0.2126 + linear[1] * 0.7152 + linear[2] * 0.0722;
};

const contrast = (a: string, b: string) => (Math.max(luminance(a), luminance(b)) + 0.05) / (Math.min(luminance(a), luminance(b)) + 0.05);

test('graph legend and sphere agree for all five file states; muted files retain status', () => {
  for (const ink of Object.values(spatialInk)) {
    for (const status of statuses) assert.equal(spatialNodeColor(ink, 'file', status, false), ink[status]);
    assert.equal(new Set(statuses.map(s => spatialNodeColor(ink, 'file', s, true))).size, statuses.length);
    for (const muted of [true, false]) {
      assert.equal(spatialNodeColor(ink, 'directory', 'changed', muted), spatialNodeColor(ink, 'directory', 'other', muted));
      for (const status of statuses) {
        // Contrast of the source inks only; not a substitute for rendered scene QA.
        const value = spatialNodeColor(ink, 'file', status, muted);
        assert.ok(contrast(value, ink.background) >= 3, status);
      }
    }
  }
});

test('real relation types remain distinct at every emphasis, including away from selection', () => {
  for (const ink of Object.values(spatialInk)) {
    for (const level of ['selected', 'context', 'muted'] as const) {
      assert.notEqual(spatialEdgeColor(ink, 'impact', level), spatialEdgeColor(ink, 'parent', level));
      assert.ok(contrast(spatialEdgeColor(ink, 'impact', level), ink.background) > contrast(spatialEdgeColor(ink, 'parent', level), ink.background));
    }
    for (const type of ['parent', 'impact'] as const) {
      assert.ok(contrast(spatialEdgeColor(ink, type, 'selected'), ink.background) > contrast(spatialEdgeColor(ink, type, 'context'), ink.background));
      assert.ok(contrast(spatialEdgeColor(ink, type, 'context'), ink.background) > contrast(spatialEdgeColor(ink, type, 'muted'), ink.background));
    }
  }
});

test('size hierarchy remains monotone and no context file or directory vanishes', () => {
  for (const kind of ['file', 'directory'] as const) {
    let previous = 0;
    for (const size of [0.45, 0.6, 0.7, 1, 1.6]) {
      const sizes = (['muted', 'context', 'highlighted', 'selected'] as const).map(e => spatialNodeScale(size, kind, e));
      assert.ok(sizes[0] > previous && sizes[0] < sizes[1] && sizes[1] < sizes[2] && sizes[2] < sizes[3]);
      previous = sizes[0];
    }
  }
  // Even a tiny change remains at least twice the radius of an ordinary muted file.
  assert.ok(spatialNodeScale(0.6, 'file', 'highlighted') >= 2 * spatialNodeScale(0.6, 'file', 'muted'));
  assert.ok(spatialNodeScale(0.7, 'file', 'highlighted') > spatialNodeScale(0.6, 'file', 'highlighted'));
  assert.ok(spatialNodeScale(1.6, 'file', 'highlighted') < 1.8);
});

test('label and selection inks reverse on paper versus graphite', () => {
  assert.ok(luminance(spatialInk.light.background) > 0.80);
  assert.ok(luminance(spatialInk.dark.background) < 0.04);
  for (const ink of Object.values(spatialInk)) {
    assert.ok(contrast(ink.label, ink.background) >= 4.5);
    assert.ok(contrast(ink.selected, ink.background) >= 7);
  }
});

test('the dark canvas keeps the original neutral black while the daylight canvas stays on paper', () => {
  const dark = spatialInk.dark;
  assert.equal(dark.background, '#0a0a0a');
  assert.equal(spatialInk.light.background, '#f4f3ef');
  for (const key of statuses) {
    assert.ok(contrast(dark[key], dark.background) >= 4.5, key);
    assert.ok(contrast(dark[key], dark.background) > contrast(dark.muted[key], dark.background), key);
  }
});
