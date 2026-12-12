import { deepStrictEqual, strictEqual } from 'node:assert/strict';
import { test } from 'node:test';
import { assessRisk, groupByDistance, reasonFor } from '../src/client/impact-groups.ts';
import { createWorkspaceStore } from '../src/client/store.ts';

const ref = (name: string, path: string) => ({ id: `${path}#${name}`, name, kind: 'function', path, language: 'typescript' });
const step = (kind: string, to: string) => ({ kind, to: ref(to, 'src/a.ts') }) as never;
const dependent = (name: string, path: string, hops: number, kind = 'calls') =>
  ({ node: ref(name, path), hops, effect: 'possible', path: [step(kind, 'run')] }) as never;
const finding = (dependents: unknown[], traversal = 'indexed') =>
  ({
    id: 'f',
    changed: { ...ref('run', 'src/a.ts'), effect: 'direct', scope: 'symbol', status: 'M', side: 'after', hunks: [] },
    traversal,
    depth: 3,
    dependents,
    hidden: { reason: [] },
  }) as never;

test('groups dependents by distance with the changed code first', () => {
  const groups = groupByDistance([finding([dependent('a', 'src/b.ts', 1), dependent('b', 'src/c.ts', 2), dependent('c', 'src/d.ts', 4)])]);
  deepStrictEqual(groups.map((group) => [group.id, group.items.length]), [['direct', 1], ['one', 1], ['two', 1], ['further', 1]]);
  strictEqual(groups[0].items[0].reason, 'Edited function');
});

test('leaves out distances without items', () => {
  deepStrictEqual(groupByDistance([finding([])]).map((group) => group.id), ['direct']);
});

test('names the reason: calls, imports or tests', () => {
  strictEqual(reasonFor('src/b.ts', [step('calls', 'run')]), 'Calls run');
  strictEqual(reasonFor('src/b.ts', [step('imports', 'run')]), 'Imports run');
  strictEqual(reasonFor('src/b.test.ts', [step('calls', 'run')]), 'Tests run');
  strictEqual(reasonFor('tests/b.py', [step('imports', 'run')]), 'Tests run');
});

test('rates risk from the number and spread of dependents and lists its drivers', () => {
  const none = assessRisk({ findings: [finding([])], coverage: { limits: [] } });
  strictEqual(none.level, 'low');
  deepStrictEqual(none.drivers, ['No dependent files found in the indexed source']);

  const few = [dependent('a', 'src/a1.ts', 1), dependent('b', 'src/a2.ts', 1), dependent('c', 'src/a3.ts', 1)];
  const medium = assessRisk({ findings: [finding(few)], coverage: { limits: [{}] as never } });
  strictEqual(medium.level, 'medium');
  deepStrictEqual(medium.drivers, ['3 dependent files, 3 within one hop', 'Coverage is partial, so more files may depend on the change']);

  const wide = ['a', 'b', 'c', 'd'].map((folder) => dependent('x', `${folder}/f.ts`, 2));
  const high = assessRisk({ findings: [finding(wide)], coverage: { limits: [] } });
  strictEqual(high.level, 'high');
  strictEqual(high.drivers[1], 'Spread across 4 top-level folders');
});

test('focusing the same file on the map twice produces a new request each time', () => {
  const store = createWorkspaceStore({ selection: { repository: 'r', merge: 1 } });
  store.getState().focusOnMap('src/a.ts');
  const first = store.getState().mapFocus;
  store.getState().focusOnMap('src/a.ts');
  strictEqual(store.getState().mapFocus!.count, first!.count + 1);
  store.getState().selectMerge(2);
  strictEqual(store.getState().mapFocus, undefined);
});
