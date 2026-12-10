import { deepStrictEqual, strictEqual } from 'node:assert/strict';
import { test } from 'node:test';
import { stepHunk } from '../src/client/hunk-steps.ts';
import { frameOffsets } from '../src/client/map-camera.ts';

test('the camera centres the highlighted files and stays inside the map', () => {
  const content = { width: 1000, height: 2000 };
  const viewport = { width: 400, height: 300 };
  deepStrictEqual(frameOffsets([{ x: 500, y: 1000 }, { x: 600, y: 1200 }], content, viewport), { left: 350, top: 950 });
  deepStrictEqual(frameOffsets([{ x: 10, y: 10 }], content, viewport), { left: 0, top: 0 });
  deepStrictEqual(frameOffsets([{ x: 990, y: 1990 }], content, viewport), { left: 600, top: 1700 });
  deepStrictEqual(frameOffsets([], content, viewport), { left: 0, top: 0 });
  deepStrictEqual(frameOffsets([{ x: 500, y: 500 }], { width: 100, height: 100 }, viewport), { left: 0, top: 0 });
});

test('stepping hunks stops at the first and last', () => {
  strictEqual(stepHunk(0, 1, 3), 1);
  strictEqual(stepHunk(2, 1, 3), 2);
  strictEqual(stepHunk(0, -1, 3), 0);
  strictEqual(stepHunk(0, 1, 0), 0);
});
