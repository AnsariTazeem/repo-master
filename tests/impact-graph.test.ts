import { deepStrictEqual, strictEqual } from 'node:assert/strict';
import { test } from 'node:test';
import type { ImpactDependent, ImpactFinding, ImpactNodeRef, ImpactStep } from '../src/server/analysis/impact/report.ts';
import { layoutImpactPath, resolveImpactSelection, sourceWindow, spanLabel } from '../src/client/impact-graph.ts';

const ref = (name: string): ImpactNodeRef => ({ id: `symbol:${name}.ts#${name}`, name, kind: 'function', path: `${name}.ts`, language: 'typescript' });
const step = (from: ImpactNodeRef, to: ImpactNodeRef, line: number): ImpactStep => ({
  kind: 'calls', basis: 'syntax', from, to, revision: 'a'.repeat(40), path: from.path,
  span: { startLine: line, startColumn: 3, endLine: line, endColumn: 9, startOffset: 0, endOffset: 6 },
});
const [shell, page, card, helper] = ['Shell', 'Page', 'Card', 'helper'].map(ref);
const dependent: ImpactDependent = { node: shell, hops: 3, effect: 'possible', path: [step(shell, page, 4), step(page, card, 9), step(card, helper, 2)] };

test('lays the path out from the dependent down to the changed endpoint', () => {
  const graph = layoutImpactPath(helper, dependent);
  deepStrictEqual(graph.nodes.map((node) => `${node.row}:${node.role}:${node.label}`), ['0:dependent:Shell', '1:via:Page', '2:via:Card', '3:changed:helper']);
  deepStrictEqual(graph.edges.map((edge) => [edge.index, edge.fromRow, edge.toRow]), [[0, 0, 1], [1, 1, 2], [2, 2, 3]]);
});

test('an endpoint without a chosen dependent is a single changed node', () => {
  const graph = layoutImpactPath(helper);
  deepStrictEqual(graph.nodes.map((node) => node.role), ['changed']);
  strictEqual(graph.edges.length, 0);
});

test('formats an edge span and reads a bounded window around it', () => {
  strictEqual(spanLabel(dependent.path[1]), 'Page.ts:9:3');
  deepStrictEqual(sourceWindow({ startLine: 9, endLine: 10 }), { start: 7, end: 12 });
  deepStrictEqual(sourceWindow({ startLine: 1, endLine: 1 }), { start: 1, end: 3 });
  deepStrictEqual(sourceWindow({ startLine: 5, endLine: 500 }, 2, 40), { start: 3, end: 42 });
});

test('a selection resolves only while the report still holds it', () => {
  const finding = { changed: { ...helper, effect: 'direct' }, dependents: [dependent] } as unknown as ImpactFinding;
  const selected = resolveImpactSelection({ endpoint: helper.id, dependent: shell.id, edge: 1 }, [finding]);
  strictEqual(selected?.step?.to.name, 'Card');
  strictEqual(resolveImpactSelection({ endpoint: helper.id, dependent: 'gone' }, [finding])?.dependent, undefined);
  strictEqual(resolveImpactSelection({ endpoint: 'gone' }, [finding]), undefined);
  strictEqual(resolveImpactSelection(undefined, [finding]), undefined);
});
