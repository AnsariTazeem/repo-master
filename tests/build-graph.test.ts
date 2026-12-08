import { deepStrictEqual, ok, strictEqual } from 'node:assert/strict';
import { test } from 'node:test';
import { buildGraph, type InputFile } from '../src/server/indexing/build-graph.ts';

const sources: Record<string, string> = {
  'app/Route.tsx': `import { lazy } from 'react';
import Opener from './Opener';
import * as helpers from './helpers';
import { shared as renamed } from './barrel';
import './style.css';

const Provider = lazy(() => import('./Provider'));

export const Route = () => {
  const local = helpers.format('x');
  renamed();
  return (
    <div>
      <Opener />
      <Provider />
      <helpers.Badge />
    </div>
  );
};

export function shadow(Opener: () => void) {
  Opener();
}
`,
  'app/Opener.tsx': `import { useThing } from './hooks';
export default function Opener() {
  useThing();
  return <span />;
}
`,
  'app/Provider.tsx': `const Provider = () => <i />;
export default Provider;
`,
  'app/hooks.ts': `export const useThing = () => 1;
export class Store {}
export interface Shape {}
`,
  'app/helpers.ts': `export function format(value: string) { return value; }
export const Badge = () => null;
`,
  'app/barrel.ts': `export { shared } from './shared';
export * from './hooks';
export type { Shape } from './hooks';
`,
  'app/shared.ts': `export function shared() { return helper(); }
function helper() { return 1; }
`,
  'app/style.css': `.a {}`,
  'app/Broken.ts': `import { gone } from './missing';
import { far } from '../far/other';
import react from 'react';
const name = './dyn';
export const load = () => import(name);
export const load2 = () => import('./hooks');
`,
};

const files: InputFile[] = Object.entries(sources).map(([path, text]) => ({ path, text }));
const revisionPaths = [...Object.keys(sources), 'far/other.ts'];
const graph = buildGraph(files, revisionPaths);
const id = (path: string, name?: string) => (name ? `symbol:${path}#${name}` : `file:${path}`);
const find = (kind: string, source: string, target: string) =>
  graph.edges.filter((edge) => edge.kind === kind && edge.source === source && edge.target === target);

test('creates file and symbol nodes with kinds, export names and spans', () => {
  const route = graph.nodes.find((node) => node.id === id('app/Route.tsx', 'Route'));
  strictEqual(route?.kind, 'component');
  deepStrictEqual(route?.exportNames, ['Route']);
  const text = sources['app/Route.tsx'];
  strictEqual(text.slice(route!.span!.startOffset, route!.span!.endOffset).startsWith('Route = () =>'), true);
  strictEqual(route?.span?.startLine, 9);
  strictEqual(route?.span?.startColumn, 14);
  strictEqual(graph.nodes.find((node) => node.id === id('app/hooks.ts', 'useThing'))?.kind, 'function');
  strictEqual(graph.nodes.find((node) => node.id === id('app/hooks.ts', 'Store'))?.kind, 'class');
  strictEqual(graph.nodes.find((node) => node.id === id('app/Broken.ts', 'load'))?.kind, 'function');
  strictEqual(graph.nodes.find((node) => node.id === id('app/Broken.ts', 'name'))?.kind, 'const');
  const opener = graph.nodes.find((node) => node.id === id('app/Opener.tsx', 'Opener'));
  deepStrictEqual(opener?.exportNames, ['default']);
  const provider = graph.nodes.find((node) => node.id === id('app/Provider.tsx', 'Provider'));
  deepStrictEqual(provider?.exportNames, ['default']);
  const css = graph.nodes.find((node) => node.id === id('app/style.css'));
  deepStrictEqual([css?.kind, css?.language], ['file', 'css']);
});

test('records imports between files with the declaration span', () => {
  const [edge] = find('imports', id('app/Route.tsx'), id('app/Opener.tsx'));
  strictEqual(sources['app/Route.tsx'].slice(edge.span.startOffset, edge.span.endOffset), "import Opener from './Opener';");
  strictEqual(edge.span.startLine, 2);
  strictEqual(find('imports', id('app/Route.tsx'), id('app/style.css')).length, 1);
});

test('records calls to imported, renamed, namespaced and local functions', () => {
  strictEqual(find('calls', id('app/Opener.tsx', 'Opener'), id('app/hooks.ts', 'useThing')).length, 1);
  strictEqual(find('calls', id('app/Route.tsx', 'Route'), id('app/helpers.ts', 'format')).length, 1);
  const [renamed] = find('calls', id('app/Route.tsx', 'Route'), id('app/shared.ts', 'shared'));
  strictEqual(sources['app/Route.tsx'].slice(renamed.span.startOffset, renamed.span.endOffset), 'renamed');
  strictEqual(find('calls', id('app/shared.ts', 'shared'), id('app/shared.ts', 'helper')).length, 1);
});

test('does not link a call to an import hidden by a parameter', () => {
  strictEqual(graph.edges.filter((edge) => edge.source === id('app/Route.tsx', 'shadow')).length, 0);
});

test('records JSX renders for default imports, namespace members and lazy bindings', () => {
  strictEqual(find('renders', id('app/Route.tsx', 'Route'), id('app/Opener.tsx', 'Opener')).length, 1);
  strictEqual(find('renders', id('app/Route.tsx', 'Route'), id('app/helpers.ts', 'Badge')).length, 1);
  const [lazy] = find('renders', id('app/Route.tsx', 'Route'), id('app/Provider.tsx', 'Provider'));
  strictEqual(lazy.basis, 'lazy-binding');
});

test('records lazy imports from the lazy binding to the loaded default export', () => {
  const [edge] = find('lazy-imports', id('app/Route.tsx', 'Provider'), id('app/Provider.tsx', 'Provider'));
  strictEqual(sources['app/Route.tsx'].slice(edge.span.startOffset, edge.span.endOffset), "import('./Provider')");
});

test('records re-exports through named, star and type-only forms', () => {
  const named = find('reexports', id('app/barrel.ts'), id('app/shared.ts', 'shared'));
  strictEqual(named.length, 1);
  strictEqual(sources['app/barrel.ts'].slice(named[0].span.startOffset, named[0].span.endOffset), 'shared');
  strictEqual(find('reexports', id('app/barrel.ts'), id('app/hooks.ts')).length, 2);
});

test('resolves a name imported through a re-export barrel', () => {
  const edge = graph.edges.find((item) => item.kind === 'calls' && item.target === id('app/shared.ts', 'shared') && item.source === id('app/Route.tsx', 'Route'));
  ok(edge);
});

test('records plain dynamic imports as imports and reports unresolved and external references', () => {
  strictEqual(find('imports', id('app/Broken.ts', 'load2'), id('app/hooks.ts')).length, 1);
  const kinds = graph.gaps.map((gap) => `${gap.kind}:${gap.path}:${gap.specifier ?? ''}`).sort();
  deepStrictEqual(kinds, [
    'dynamic-import:app/Broken.ts:',
    'external-module:app/Broken.ts:react',
    'external-module:app/Route.tsx:react',
    'out-of-scope:app/Broken.ts:../far/other',
    'unresolved-module:app/Broken.ts:./missing',
  ]);
});
