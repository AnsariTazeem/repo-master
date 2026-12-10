import assert from 'node:assert/strict';
import test from 'node:test';
import type { ImpactDependent, ImpactFinding, PatchHunk } from '../src/client/api.ts';
import {
  callPath,
  callPathTitle,
  groupChangedFiles,
  groupDependents,
  hunkLabel,
  overviewFacts,
  overviewSummary,
  patchCounts,
  stepHunk,
} from '../src/client/dock-view.ts';
import { defaultFilters } from '../src/client/map-scene.ts';

const files = [
  ...Array.from({ length: 9 }, (_, index) => ({ status: 'M' as const, path: `src/reconnect/file${index}.ts` })),
  { status: 'A' as const, path: 'src/session/connect.ts' },
  { status: 'D' as const, path: 'docs/old.md' },
];

test('the overview summary and fact cards come from the groups', () => {
  const groups = [
    { label: 'Source', count: 2, files: [{ path: 'a.ts', status: 'M' as const }, { path: 'b.ts', status: 'A' as const }] },
    { label: 'Tests', count: 1, files: [{ path: 'a.test.ts', status: 'M' as const }] },
  ];
  assert.equal(overviewSummary({ changedFiles: 3, groups }), 'This merge changed 3 files in 2 groups. Most of it is in source and tests.');
  assert.equal(overviewSummary({ changedFiles: 0, groups: [] }), 'The merge changed no files.');
  assert.deepEqual(overviewFacts(groups), [
    { title: 'Source', line: '2 files · 1 edited, 1 added' },
    { title: 'Tests', line: '1 file · 1 edited' },
  ]);
  assert.equal(overviewFacts(Array.from({ length: 6 }, () => groups[0])).length, 4);
});

test('changed files group by folder with a show-more count, a search and change filters', () => {
  const groups = groupChangedFiles(files, '', defaultFilters);
  assert.equal(groups[0].folder, 'src/reconnect');
  assert.equal(groups[0].count, 9);
  assert.equal(groups[0].shown.length, 5);
  assert.equal(groups[0].hidden, 4);
  assert.equal(groupChangedFiles(files, '', defaultFilters, new Set(['src/reconnect']))[0].hidden, 0);
  assert.deepEqual(groupChangedFiles(files, 'SESSION/connect', defaultFilters).map((group) => group.folder), ['src/session']);
  assert.ok(!groupChangedFiles(files, '', { ...defaultFilters, deleted: false }).some((group) => group.folder === 'docs'));
});

test('hunk labels, counts and stepping stay inside the patch', () => {
  const hunks: PatchHunk[] = [
    {
      oldStart: 1,
      oldLines: 2,
      newStart: 1,
      newLines: 3,
      section: '',
      lines: [
        { kind: 'context', oldLine: 1, newLine: 1, text: 'a' },
        { kind: 'remove', oldLine: 2, newLine: null, text: 'b' },
        { kind: 'add', oldLine: null, newLine: 2, text: 'c' },
        { kind: 'add', oldLine: null, newLine: 3, text: 'd' },
      ],
    },
  ];
  assert.deepEqual(patchCounts(hunks), { added: 2, removed: 1 });
  assert.equal(hunkLabel(1, 4), 'Hunk 2 of 4');
  assert.equal(stepHunk(0, 4, -1), 0);
  assert.equal(stepHunk(3, 4, 1), 3);
  assert.equal(stepHunk(1, 4, 1), 2);
});

const ref = (id: string, name: string, kind: 'function' | 'file', path: string) => ({ id, name, kind, path, language: 'typescript' });
const span = { startLine: 42, startColumn: 1, endLine: 42, endColumn: 9, startOffset: 0, endOffset: 8 };
const step = (from: ReturnType<typeof ref>, to: ReturnType<typeof ref>, kind: 'calls' | 'imports' = 'calls') => ({
  kind,
  basis: 'syntax' as const,
  from,
  to,
  revision: 'a'.repeat(40),
  path: from.path,
  span,
});

test('a dependent becomes boxes from the caller down to the changed code, joined by relations', () => {
  const open = ref('1', 'openSession', 'function', 'src/session/open.ts');
  const connect = ref('2', 'connect', 'function', 'src/session/connect.ts');
  const dependent = { node: open, hops: 1, effect: 'possible', path: [step(open, connect)] } as unknown as ImpactDependent;
  const path = callPath(dependent);
  assert.deepEqual(path.boxes.map((box) => [box.role, box.name]), [['Caller', 'openSession()'], ['Changed function', 'connect()']]);
  assert.deepEqual(path.arrows, ['calls']);
  assert.equal(callPathTitle(path), '1-hop call path');
});

test('the changed function reaches the code it calls as a third box', () => {
  const open = ref('1', 'openSession', 'function', 'src/session/open.ts');
  const connect = ref('2', 'connect', 'function', 'src/session/connect.ts');
  const socket = ref('5', 'dial', 'function', 'src/net/socket.ts');
  const dependent = { node: open, hops: 1, effect: 'possible', path: [step(open, connect)] } as unknown as ImpactDependent;
  const path = callPath(dependent, step(connect, socket));
  assert.deepEqual(path.boxes.map((box) => [box.role, box.name]), [['Caller', 'openSession()'], ['Changed function', 'connect()'], ['Dependency', 'dial()']]);
  assert.deepEqual(path.arrows, ['calls', 'calls']);
  assert.equal(callPathTitle(path), '2-hop call path');
});

test('a dependent of several changed symbols is listed once per file group', () => {
  const open = ref('1', 'openSession', 'function', 'src/session/open.ts');
  const a = ref('2', 'connect', 'function', 'src/session/connect.ts');
  const b = ref('3', 'close', 'function', 'src/session/connect.ts');
  const findings = [a, b].map((changed) => ({ id: changed.id, changed, dependents: [{ node: open, hops: 1, effect: 'possible', path: [step(open, changed)] }] })) as unknown as ImpactFinding[];
  assert.equal(groupDependents(findings, defaultFilters)[0].items.length, 1);
});

test('dependents group by file and respect the relationship and node filters', () => {
  const open = ref('1', 'openSession', 'function', 'src/session/open.ts');
  const retry = ref('3', 'retry', 'function', 'src/session/open.ts');
  const file = ref('4', 'index.ts', 'file', 'src/index.ts');
  const connect = ref('2', 'connect', 'function', 'src/session/connect.ts');
  const dependents = [
    { node: open, hops: 1, effect: 'possible', path: [step(open, connect)] },
    { node: retry, hops: 1, effect: 'possible', path: [step(retry, connect)] },
    { node: file, hops: 1, effect: 'possible', path: [step(file, connect, 'imports')] },
  ];
  const findings = [{ id: 'f', changed: connect, dependents }] as unknown as ImpactFinding[];
  const all = groupDependents(findings, defaultFilters);
  assert.deepEqual(all.map((group) => [group.path, group.items.length]), [['src/session/open.ts', 2], ['src/index.ts', 1]]);
  assert.deepEqual(groupDependents(findings, { ...defaultFilters, imports: false }).map((group) => group.path), ['src/session/open.ts']);
  assert.deepEqual(groupDependents(findings, { ...defaultFilters, functions: false }).map((group) => group.path), ['src/index.ts']);
});

test('binary paths are recognised by extension', async () => {
  const { isBinaryPath } = await import('../src/client/dock-view.ts');
  assert.equal(isBinaryPath('assets/logo.PNG'), true);
  assert.equal(isBinaryPath('native.bin'), true);
  assert.equal(isBinaryPath('src/binary.ts'), false);
});
