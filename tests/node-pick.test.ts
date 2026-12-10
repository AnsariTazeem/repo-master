import { deepStrictEqual, ok, strictEqual } from 'node:assert/strict';
import { test } from 'node:test';
import { labelPlacement, minPickRadius, nearestNodes, pickNode, type ScreenNode } from '../src/client/node-pick.ts';

const node = (index: number, x: number, y: number, radius = 6, depth = 10): ScreenNode => ({ index, x, y, radius, depth });

test('the node nearest to the cursor is picked, not a neighbour', () => {
  const nodes = [node(0, 100, 100), node(1, 108, 100), node(2, 300, 300)];
  strictEqual(pickNode({ x: 107, y: 100 }, nodes), 1);
  strictEqual(pickNode({ x: 101, y: 100 }, nodes), 0);
});

test('nothing is picked away from every node', () => {
  strictEqual(pickNode({ x: 200, y: 200 }, [node(0, 100, 100)]), undefined);
});

test('small nodes keep a minimum pick radius', () => {
  const small = node(0, 100, 100, 1);
  strictEqual(pickNode({ x: 100 + minPickRadius - 1, y: 100 }, [small]), 0);
  strictEqual(pickNode({ x: 100 + minPickRadius + 2, y: 100 }, [small]), undefined);
});

test('equal distances go to the node closer to the camera', () => {
  const nodes = [node(0, 100, 100, 6, 50), node(1, 100, 100, 6, 20)];
  strictEqual(pickNode({ x: 102, y: 100 }, nodes), 1);
});

test('the nearest nodes are ranked within the range', () => {
  const nodes = [node(0, 10, 0), node(1, 5, 0), node(2, 500, 0), node(3, 20, 0)];
  deepStrictEqual(nearestNodes({ x: 0, y: 0 }, nodes, 2, 100), [1, 0]);
});

test('the hover label sits beside its node with a leader line that starts at the node and ends at the label', () => {
  const area = { width: 800, height: 600 };
  const label = { width: 120, height: 24 };
  const placed = labelPlacement({ x: 400, y: 300, radius: 6 }, label, area);
  ok(Math.hypot(placed.line.x1 - 400, placed.line.y1 - 300) <= 6.01);
  ok(placed.line.x2 >= placed.left - 0.01 && placed.line.x2 <= placed.left + label.width + 0.01);
  ok(placed.line.y2 >= placed.top && placed.line.y2 <= placed.top + label.height);
  ok(Math.hypot(placed.line.x2 - 400, placed.line.y2 - 300) < 60, 'the label stays close to its node');
});

test('the hover label flips to the left near the right edge and below near the top', () => {
  const placed = labelPlacement({ x: 790, y: 5, radius: 6 }, { width: 120, height: 24 }, { width: 800, height: 600 });
  ok(placed.left + 120 <= 800);
  ok(placed.top > 5);
});
