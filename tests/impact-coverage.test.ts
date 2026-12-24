import { impactGraphInput } from '../src/client/map-evidence.ts';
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
  deepStrictEqual(model.counts, { directSymbols: 2, indirectSymbols: 0, fileReferenceFiles: 0 });
  strictEqual(model.affected, undefined);
  deepStrictEqual(model.findings.map(f => f.dependents.map(d => d.node.id)), [['caller', 'outside'], ['outside']]);
  deepStrictEqual(model.limits[0].paths, ['also-changed.ts']);
});

test('does not present an unchecked change or an incomplete historical path as a clean result', () => {
  const direct = node('before'), caller = node('caller');
  const stale = describeImpactCoverage(report([changed(direct, [pathTo(caller, direct, comparison.before)])], 1));
  match(stale.affected ?? '', /could be verified/);
  match(stale.limits[0].detail, /no complete source path/);
  deepStrictEqual(stale.findings[0].dependents, []);
  const unexamined = describeImpactCoverage(report([], 1));
  match(unexamined.affected ?? '', /No dependency search/);
  match(unexamined.limits[0].detail, /does not record dependency coverage/);
  const checked = describeImpactCoverage(report([changed(direct)], 1));
  strictEqual(checked.affected, 'No dependents found in the code checked.');
  const edited = describeImpactCoverage(report([changed(direct, [pathTo(caller, direct)]), changed(caller)], 2));
  match(edited.affected ?? '', /themselves changed/);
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

const via = (from: ImpactNodeRef, ...next: ImpactNodeRef[]): ImpactDependent => ({
  node: from, hops: next.length, effect: 'possible',
  path: next.map((to, i) => pathTo(i === 0 ? from : next[i - 1], to).path[0]),
});

test('uses the shortest verified symbol path across changed endpoints, regardless of report order', () => {
  const a = node('a'), b = node('b'), bridge = node('bridge');
  const both = node('both', 'view.ts'), onlyIndirect = node('render', 'view.ts'), onlyDirect = node('click', 'view.ts');
  const long = changed(a, [via(both, bridge, a), via(onlyIndirect, bridge, a)]);
  const short = changed(b, [pathTo(onlyDirect, b), pathTo(both, b)]);
  for (const order of [[long, short], [short, long]]) {
    const model = describeImpactCoverage(report(order, 2));
    deepStrictEqual(model.counts, { directSymbols: 2, indirectSymbols: 1, fileReferenceFiles: 0 });
    // Both evidence paths for the same symbol are still available for inspection.
    strictEqual(model.findings.flatMap(f => f.dependents).filter(d => d.node.id === both.id).length, 2);
  }
});

test('a five-hop expanded path is still one indirect symbol, not five affected entries', () => {
  const api = node('api'), user = node('user');
  const trail = via(user, node('a'), node('b'), node('c'), node('d'), api);
  const result = changed(api, [trail]);
  result.depth = 5;
  result.budgets = { ...budgets, depth: 5 };
  const data = report([result], 1);
  data.depth = { ...data.depth, requested: 5, endpoint: api.id };
  const model = describeImpactCoverage(data);
  deepStrictEqual(model.counts, { directSymbols: 0, indirectSymbols: 1, fileReferenceFiles: 0 });
});

test('file nodes and file-only paths count separately from symbol-level evidence', () => {
  const api = node('api'), bridge = node('module', 'module.ts', 'file');
  const entry = node('entry', 'entry.ts', 'file'), caller = node('caller');
  const model = describeImpactCoverage(report([changed(api, [
    pathTo(entry, api), via(caller, bridge, api),
  ])], 1));
  deepStrictEqual(model.counts, { directSymbols: 0, indirectSymbols: 0, fileReferenceFiles: 2 });
});

test('an incomplete shorter path cannot promote an indirect symbol to direct', () => {
  const a = node('a'), b = node('b'), bridge = node('bridge'), caller = node('caller');
  const model = describeImpactCoverage(report([
    changed(a, [pathTo(caller, a, comparison.before)]), changed(b, [via(caller, bridge, b)]),
  ], 2));
  deepStrictEqual(model.counts, { directSymbols: 0, indirectSymbols: 1, fileReferenceFiles: 0 });
  match(model.limits[0].detail, /no complete source path/);
});

test('keeps a file-only use from shortening a symbol path and counts a referencing file only once', () => {
  const a = node('a'), b = node('b'), bridge = node('bridge');
  const caller = node('caller', 'view.ts'), neighbor = node('neighbor', 'view.ts');
  const fallback = (from: ImpactNodeRef) => {
    const d = pathTo(from, a);
    d.path[0].basis = 'file';
    return d;
  };
  const model = describeImpactCoverage(report([
    changed(a, [fallback(caller), fallback(neighbor)]),
    changed(b, [via(caller, bridge, b)]),
  ], 2));
  deepStrictEqual(model.counts, { directSymbols: 0, indirectSymbols: 1, fileReferenceFiles: 1 });
});

test('does not present an edited file as additional file-level reach', () => {
  const api = node('api', 'edit.ts'), caller = node('caller', 'edit.ts');
  const fileOnly = pathTo(caller, api);
  fileOnly.path[0].basis = 'file';
  const model = describeImpactCoverage(report([changed(api, [fileOnly])], 1));
  deepStrictEqual(model.counts, { directSymbols: 0, indirectSymbols: 0, fileReferenceFiles: 0 });
  strictEqual(model.affected, 'File-level references were found only in files changed by this PR; no additional symbols or files were identified.');
  strictEqual(model.findings[0].dependents.length, 1);
});

test('map links project the verified adjacent files, not a shortcut or a stale reference', () => {
  const a = node('a'), b = node('b'), c = node('c'), other = node('other', c.path);
  const valid = via(c, other, b, a);
  const wrongSide = pathTo(node('stale'), a, comparison.before);
  const disconnected = via(node('unresolved'), b, a);
  disconnected.path[1] = { ...disconnected.path[1], from: node('different') };
  const data = report([changed(a, [valid, valid, wrongSide, disconnected])], 1);
  const projection = impactGraphInput(data, [{ path: a.path }]);
  deepStrictEqual(projection.impacted, [c.path]);
  deepStrictEqual(projection.impactEdges, [{ from: b.path, to: c.path }, { from: a.path, to: b.path }]);
  deepStrictEqual(projection.findings[0].dependents.map(d => d.node.id), [c.id, c.id]);
});
