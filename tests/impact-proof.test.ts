import assert from 'node:assert/strict';
import { test } from 'node:test';
import { describeEdge, edgeProofLabel, proofForPath } from '../src/client/impact-proof.ts';
import { reasonFor } from '../src/client/impact-groups.ts';
import type { ImpactDependent, ImpactFinding, ImpactNodeRef, ImpactStep } from '../src/server/analysis/impact/report.ts';

const comparison = { before: 'a'.repeat(40), landed: 'b'.repeat(40) };
const ref = (name: string): ImpactNodeRef => ({ id: name, name, path: `${name}.ts`, kind: 'function', language: 'typescript' });
const [caller, middle, target] = ['caller', 'middle', 'target'].map(ref);
const edge = (from: ImpactNodeRef, to: ImpactNodeRef, overrides: Partial<ImpactStep> = {}): ImpactStep => ({
  kind: 'calls', basis: 'syntax', from, to, path: from.path, revision: comparison.landed,
  span: { startLine: 2, endLine: 2, startColumn: 1, endColumn: 3, startOffset: 3, endOffset: 5 }, ...overrides,
});
const finding = { changed: { ...target, side: 'after' }, traversal: 'indexed' } as ImpactFinding;
const dep = (...path: ImpactStep[]): ImpactDependent => ({ node: caller, hops: path.length, path, effect: 'possible' });

test('a pinned call, import and reference have distinct labels; a file fallback never becomes a call to a symbol', () => {
  const call = edge(caller, target);
  assert.equal(proofForPath(finding, dep(call), comparison), 'symbol');
  assert.equal(edgeProofLabel(call), 'Call in source');
  assert.equal(edgeProofLabel({ ...call, kind: 'imports' }), 'Import in source');
  assert.equal(edgeProofLabel({ ...call, kind: 'references' }), 'Reference in source');
  const fallback = edge(caller, { ...target, kind: 'file' }, { basis: 'file' });
  assert.equal(proofForPath(finding, dep(fallback), comparison), 'file');
  assert.equal(edgeProofLabel(fallback), 'File reference only');
  assert.equal(describeEdge(fallback), 'References target.ts (file only)');
  assert.equal(reasonFor('tests/example.ts', [fallback]), 'References target.ts (file only) (test file)');
  const fileImport = edge(caller, { ...target, kind: 'file' }, { kind: 'imports' });
  assert.equal(edgeProofLabel(fileImport), 'File reference only');
  assert.equal(describeEdge(fileImport), 'Imports target.ts (file only)');
  assert.equal(reasonFor('entry.ts', []), 'No source path');
});

test('every hop must connect both endpoints at the exact revision with a resolved target and source span', () => {
  const first = edge(caller, middle), last = edge(middle, target);
  assert.equal(proofForPath(finding, dep(first, last), comparison), 'symbol');
  assert.equal(proofForPath(finding, dep(first, { ...last, basis: 'file' }), comparison), 'file');
  for (const bad of [
    dep(), dep(last), dep(first), dep(first, edge(caller, target)), { ...dep(first, last), hops: 4 },
    dep(first, { ...last, revision: comparison.before }), dep(first, { ...last, path: 'other.ts' }),
    dep(first, { ...last, to: { ...target, path: '' } }), dep(first, { ...last, kind: 'unresolved-module' as never }),
    dep(first, { ...last, basis: 'unresolved' as never }), dep(first, { ...last, span: undefined as never }), dep(first, { ...last, span: { ...last.span, startLine: 0 } }),
  ]) assert.equal(proofForPath(finding, bad, comparison), 'unverified');
  assert.equal(proofForPath(finding, dep(edge(caller, target, { revision: 'main' })), { ...comparison, landed: 'main' }), 'unverified');
  const prior = { ...finding, changed: { ...finding.changed, side: 'before' as const } };
  assert.equal(proofForPath(prior, dep(edge(caller, target, { revision: comparison.before })), comparison), 'symbol');
  assert.equal(proofForPath(prior, dep(edge(caller, target)), comparison), 'unverified');
});
