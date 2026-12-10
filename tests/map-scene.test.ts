import assert from 'node:assert/strict';
import test from 'node:test';
import {
  callName,
  changeVisible,
  collectPackages,
  containersOf,
  defaultFilters,
  filterSummary,
  layoutPackages,
  maxPackages,
  neighborhood,
  packageLinks,
  packageOf,
  project,
  statusLine,
  viewChip,
  type TreeNameEntry,
} from '../src/client/map-scene.ts';

const dir = (path: string, fileCount: number): TreeNameEntry => ({ name: path.split('/').at(-1)!, path, kind: 'directory', fileCount });
const root = [dir('apps', 9), dir('packages', 40), dir('docs', 2), { name: 'package.json', path: 'package.json', kind: 'file' as const, fileCount: 1 }];
const children = {
  apps: [dir('apps/web', 9)],
  packages: [dir('packages/session', 20), dir('packages/transport', 12), dir('packages/gateway', 8)],
};

test('container folders contribute their subfolders as packages, largest first', () => {
  assert.deepEqual(containersOf(root), ['apps', 'packages']);
  const { packages, omitted } = collectPackages(root, children);
  assert.deepEqual(
    packages.map((pkg) => pkg.path),
    ['packages/session', 'packages/transport', 'apps/web', 'packages/gateway', 'docs'],
  );
  assert.equal(omitted, 0);
  assert.equal(packages.find((pkg) => pkg.path === 'docs')!.group, '');
});

test('a very large repository draws a bounded number of packages and counts the rest', () => {
  const many = Array.from({ length: maxPackages + 15 }, (_, index) => dir(`pkg${String(index).padStart(3, '0')}`, 5));
  const { packages, omitted } = collectPackages(many, {});
  assert.equal(packages.length, maxPackages);
  assert.equal(omitted, 15);
  assert.equal(statusLine({ shown: packages.length, omitted }), `${maxPackages} packages shown (15 more not drawn) · Expand a package to see its files`);
});

test('links form a tree per group and neighborhoods follow hops', () => {
  const { packages } = collectPackages(root, children);
  const links = packageLinks(packages);
  const reach = neighborhood(links, 'packages/session', 1);
  assert.equal(reach.get('packages/session'), 0);
  assert.equal(reach.get('packages/transport'), 1);
  assert.ok(!reach.has('apps/web') || reach.get('apps/web')! >= 1);
  const wide = neighborhood(links, 'apps/web', 5);
  assert.equal(wide.size, packages.length);
  assert.equal(neighborhood([], 'x', 3).size, 1);
});

test('the layout is stable and the 3D projection differs from the flat one', () => {
  const { packages } = collectPackages(root, children);
  const first = layoutPackages(packages);
  assert.deepEqual([...layoutPackages(packages)], [...first]);
  const point = first.get('packages/transport')!;
  const flat = project(point, '2d');
  const deep = project(point, '3d');
  assert.equal(flat.scale, 1);
  assert.notDeepEqual(flat, deep);
  assert.ok(Number.isFinite(deep.x) && Number.isFinite(deep.y));
});

test('the filter label names what stays on and the change filters apply to files', () => {
  assert.equal(filterSummary(defaultFilters, false), 'Filters');
  assert.equal(filterSummary({ ...defaultFilters, files: false, functions: false, imports: false }, false), 'Filters · Calls');
  assert.equal(filterSummary({ ...defaultFilters, edited: false }, false), 'Filters');
  assert.equal(filterSummary({ ...defaultFilters, edited: false }, true), 'Filters · Files, Functions +5');
  assert.equal(filterSummary({ ...defaultFilters, files: false, functions: false, calls: false, imports: false }, false), 'Filters · None');
  assert.equal(changeVisible({ ...defaultFilters, added: false }, 'A'), false);
  assert.equal(changeVisible({ ...defaultFilters, edited: false }, 'T'), false);
  assert.equal(changeVisible(defaultFilters, 'D'), true);
});

test('chips and status lines read as plain sentences', () => {
  assert.equal(viewChip({ branch: 'main', revision: '9a47d2c1234' }), 'main @ 9a47d2c');
  assert.equal(viewChip({ branch: 'main', revision: '9a47d2c1234', merge: 287 }), 'PR #287 · 9a47d2c');
  assert.equal(viewChip({ branch: 'main' }), 'main');
  assert.equal(statusLine({ shown: 7 }), '7 packages shown · Expand a package to see its files');
  assert.equal(statusLine({ shown: 1 }), '1 package shown · Expand a package to see its files');
  assert.equal(statusLine({ shown: 7, focusName: 'Session', neighbors: 2 }), 'Focused on Session · 2 neighboring packages');
  assert.equal(statusLine({ shown: 7, focusName: 'Session', neighbors: 1 }), 'Focused on Session · 1 neighboring package');
});

test('paths resolve to the deepest package and symbols read as calls', () => {
  const { packages } = collectPackages(root, children);
  assert.equal(packageOf(packages, 'packages/session/src/connect.ts')?.id, 'packages/session');
  assert.equal(packageOf(packages, 'README.md'), undefined);
  assert.equal(callName('openSession', 'function'), 'openSession()');
  assert.equal(callName('connect.ts', 'file'), 'connect.ts');
});

test('a large group is a tree so that hops reach further packages step by step', () => {
  const group = Array.from({ length: 13 }, (_, index) => ({ id: `p${index}`, name: `p${index}`, path: `p${index}`, group: '', fileCount: 100 - index }));
  const links = packageLinks(group);
  assert.equal(links.length, 12);
  assert.equal(neighborhood(links, 'p0', 1).size, 4);
  assert.equal(neighborhood(links, 'p0', 2).size, 13);
  assert.ok(neighborhood(links, 'p12', 1).has('p3'));
});
