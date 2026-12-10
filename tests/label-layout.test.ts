import assert from 'node:assert/strict';
import { test } from 'node:test';
import { placeLabels, type LabelRequest } from '../src/client/label-layout.ts';

const request = (id: string, x: number, y: number, priority = 0): LabelRequest => ({ id, text: 'Edited · helper()', x, y, below: 14, above: 8, priority });

test('a label near the left edge is shifted to stay inside the canvas', () => {
  const placed = placeLabels([request('a', 4, 100)], 800, 600).get('a')!;
  assert.ok(4 + placed.dx - 60 >= 0);
  assert.ok(placed.dx > 0);
});

test('labels on nearby nodes never overlap', () => {
  const requests = [request('a', 300, 200, 2), request('b', 310, 205), request('c', 305, 210)];
  const placed = placeLabels(requests, 800, 600);
  const boxes = [...placed].map(([id, label]) => {
    const node = requests.find((item) => item.id === id)!;
    const centre = node.x + label.dx;
    return { left: centre - 60, right: centre + 60, top: node.y + label.dy - 12, bottom: node.y + label.dy + 4 };
  });
  for (const [i, a] of boxes.entries()) {
    for (const b of boxes.slice(i + 1)) assert.ok(a.right <= b.left || a.left >= b.right || a.bottom <= b.top || a.top >= b.bottom);
  }
  assert.ok(placed.has('a'));
});

test('a label that fits nowhere is left out', () => {
  assert.equal(placeLabels([request('a', 10, 10)], 40, 600).has('a'), false);
});

test('a label stays clear of a reserved control area', () => {
  const reserved = { left: 10, right: 200, top: 540, bottom: 580 };
  const placed = placeLabels([request('a', 100, 560)], 800, 600, [reserved]);
  const label = placed.get('a');
  if (!label) return;
  const baseline = 560 + label.dy;
  assert.ok(baseline + 4 <= reserved.top || baseline - 12 >= reserved.bottom);
});
