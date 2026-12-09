import { deepStrictEqual, strictEqual } from 'node:assert/strict';
import { test } from 'node:test';
import { graphGeometry, graphRow, mergeRows, mergeRowHeight, mergesNeedingCounts, scrollTopForRow, visibleRange } from '../src/client/merge-list.ts';

const merge = (number: number, mergedAt?: string) => ({ number, url: '', before: '', landed: '', ...(mergedAt ? { mergedAt } : {}) });

test('renders only the rows around the viewport', () => {
  const total = 2000;
  const top = visibleRange(0, 440, total);
  strictEqual(top.start, 0);
  strictEqual(top.end - top.start < 20, true);
  const middle = visibleRange(1000 * mergeRowHeight, 440, total);
  strictEqual(middle.start > 900 && middle.end < 1020, true);
  deepStrictEqual(visibleRange(10_000_000, 440, 5).end, 5);
  strictEqual(visibleRange(-50, 440, 3).start, 0);
});

test('scrolls the least distance that reveals a row', () => {
  strictEqual(scrollTopForRow(2, 0, 4 * mergeRowHeight), 0);
  strictEqual(scrollTopForRow(10, 0, 4 * mergeRowHeight), 7 * mergeRowHeight);
  strictEqual(scrollTopForRow(1, 5 * mergeRowHeight, 4 * mergeRowHeight), mergeRowHeight);
});

test('adds merges without duplicating a PR and keeps the newest first', () => {
  const loaded = [merge(5, '2026-02-05T00:00:00Z'), merge(3, '2026-02-03T00:00:00Z')];
  const next = mergeRows(loaded, [merge(3, '2026-02-03T00:00:00Z'), merge(4, '2026-02-04T00:00:00Z'), merge(9)]);
  deepStrictEqual(next.map((item) => item.number), [5, 4, 3, 9]);
});

test('lists visible ready merges whose file count is unknown', () => {
  const rows = [merge(5), { ...merge(4), status: 'queued' as const }, merge(3), merge(2), { ...merge(1), status: 'partial' as const }];
  deepStrictEqual(mergesNeedingCounts(rows, 0, 4, new Map([[3, 7]])), [5, 2]);
  deepStrictEqual(mergesNeedingCounts(rows, 4, 10, new Map()), [1]);
});

test('draws one branch per merge that leaves and rejoins the main line', () => {
  const first = graphRow(0, 3, false);
  const middle = graphRow(1, 3, false);
  const last = graphRow(2, 3, false);
  strictEqual(first.nodeX, graphGeometry.nodeX);
  strictEqual(first.nodeY, middle.nodeY);
  strictEqual(first.mainFrom > 0, true);
  strictEqual(middle.mainFrom, 0);
  strictEqual(middle.mainTo, mergeRowHeight);
  strictEqual(last.mainTo < mergeRowHeight, true);
  strictEqual(first.branch.startsWith(`M ${graphGeometry.mainX} `), true);
  strictEqual(first.branch.endsWith(`${graphGeometry.mainX} ${first.nodeY + graphGeometry.reach}`), true);
});

test('keeps the main line running below the last row while older merges can load', () => {
  strictEqual(graphRow(2, 3, true).mainTo, mergeRowHeight);
  strictEqual(graphRow(0, 1, false).mainTo < mergeRowHeight, true);
});
