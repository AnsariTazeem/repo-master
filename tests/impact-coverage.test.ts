import { deepStrictEqual, match, strictEqual } from 'node:assert/strict';
import { test } from 'node:test';
import { describeImpactCoverage } from '../src/client/impact-coverage.ts';
import type { ImpactDependent, ImpactFinding, ImpactNodeRef, ImpactReport } from '../src/client/api.ts';

const comparison = { before: 'a'.repeat(40), landed: 'b'.repeat(40) };
const budgets = { depth: 2, fanOut: 5, nodes: 15 };
const node = (id: string, path = id + '.ts', kind: ImpactNodeRef['kind'] = 'function'): ImpactNodeRef =>
  ({ id, name: id, path, kind, language: 'typescript' });
const changed = (n: ImpactNodeRef, dependents: ImpactDependent[] = []): ImpactFinding => ({
  id: n.id, changed: { ...n, side: 'after', scope: n.kind === 'file' ? 'file' : 'symbol', effect: 'direct', status: 'M', hunks: [] },
  traversal: 'indexed', depth: 2, budgets, dependents, hidden: { fanOut: 0, nodes: 0, depth: 0, reason: [] },
});
const pathTo = (from: ImpactNodeRef, to: ImpactNodeRef, revision = comparison.landed): ImpactDependent => ({
  node: from, hops: 1, effect: 'possible', path: [{ from, to, path: from.path, revision, kind: 'calls', basis: 'syntax',
    span: { startLine: 2, endLine: 2, startColumn: 1, endColumn: 2, startOffset: 1, endOffset: 2 } }],
});
const report = (findings: ImpactFinding[], changedFiles: number): ImpactReport => ({
  repository: 'acme/app', merge: 5, comparison, state: 'available', depth: { default: 2, max: 5, requested: 2 },
  budgets, findings, summary: { changedFiles, endpoints: findings.length, symbols: findings.length, dependents: 0 },
  coverage: { limits: [] }, effects: [],
});

test('counts each evidenced dependent once; keeps untouched callers inside an edited file, not changed nodes', () => {
  const left = node('left', 'one.ts'), right = node('right', 'one.ts'), caller = node('caller', 'one.ts');
  const file = node('file', 'also-changed.ts', 'file'), untouched = node('outside');
  const model = describeImpactCoverage(report([
    changed(left, [pathTo(right, left), pathTo(caller, left), pathTo(file, left), pathTo(untouched, left)]),
    changed(right, [pathTo(untouched, right)]),
  ], 2), [{ path: 'one.ts' }, { path: 'also-changed.ts' }]);
  strictEqual(model.affected, '2 possible dependents found in the indexed source.');
  deepStrictEqual(model.findings.map(f => f.dependents.map(d => d.node.id)), [['caller', 'outside'], ['outside']]);
  deepStrictEqual(model.limits[0].paths, ['also-changed.ts']);
});

test('does not present an unchecked change or an incomplete historical path as a clean result', () => {
  const direct = node('before'), caller = node('caller');
  const stale = describeImpactCoverage(report([changed(direct, [pathTo(caller, direct, comparison.before)])], 1));
  match(stale.affected, /could be verified/);
  match(stale.limits[0].detail, /no complete source path/);
  deepStrictEqual(stale.findings[0].dependents, []);
  const unexamined = describeImpactCoverage(report([], 1));
  match(unexamined.affected, /No dependency search/);
  match(unexamined.limits[0].detail, /does not record dependency coverage/);
  const checked = describeImpactCoverage(report([changed(direct)], 1));
  strictEqual(checked.affected, 'No dependents found in the code checked.');
  const edited = describeImpactCoverage(report([changed(direct, [pathTo(caller, direct)]), changed(caller)], 2));
  match(edited.affected, /themselves changed/);
});

test('coverage gaps stay factual and scoped; positive checks are not warnings', () => {
  const finding = changed(node('api'));
  finding.hidden.reason = ['More dependents lie beyond two hops'];
  const data = report([finding], 2);
  data.coverage.limits = [
    { kind: 'dependents-checked', detail: 'Checked three files', count: 3, paths: [] },
    { kind: 'unresolved-reference', detail: 'Unresolved imports', count: 3, paths: ['api.ts'] },
    { kind: 'out-of-scope', detail: 'No indexer for this language', count: 1, paths: ['query.sql'] },
  ];
  const model = describeImpactCoverage(data, [{ path: 'api.ts' }, { path: 'query.sql' }]);
  deepStrictEqual(model.limits, [
    { detail: 'Unresolved imports', paths: ['api.ts'] },
    { detail: 'No indexer for this language', paths: ['query.sql'] },
    { detail: 'More dependents lie beyond two hops', paths: ['api.ts'] },
  ]);
});
