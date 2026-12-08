import { deepStrictEqual, ok } from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { test } from 'node:test';

const root = resolve('src/server');
const sourceFiles = (dir: string): string[] =>
  readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    return entry.isDirectory() ? sourceFiles(path) : path.endsWith('.ts') ? [path] : [];
  });

const domains = readdirSync(root, { withFileTypes: true }).filter((entry) => entry.isDirectory()).map((entry) => entry.name);
const domainOf = (file: string) => {
  const [first] = relative(root, file).split('/');
  return domains.includes(first) ? first : undefined;
};

/** Imports of one source file as [file, target file] pairs, for relative specifiers only. */
const imports = (file: string) =>
  [...readFileSync(file, 'utf8').matchAll(/(?:from|import)\s*\(?\s*'(\.[^']+)'/g)].map((match) => [file, resolve(dirname(file), match[1])] as const);

const crossings = sourceFiles(root).flatMap(imports).flatMap(([from, to]) => {
  const source = domainOf(from);
  const target = domainOf(to);
  return source && target && source !== target ? [{ from, to, source, target }] : [];
});

test('every domain module has one public entry', () => {
  for (const domain of domains) {
    ok(existsSync(join(root, domain, 'index.ts')), `${domain} has no index.ts`);
    ok(sourceFiles(join(root, domain)).some((file) => !file.endsWith('/index.ts')), `${domain} has no modules`);
  }
});

test('modules reach other domains only through their entry', () => {
  const deep = crossings.filter(({ to, target }) => to !== join(root, target, 'index.ts'));
  deepStrictEqual(deep.map(({ from, to }) => `${relative(root, from)} -> ${relative(root, to)}`), []);
});

test('domain modules have no circular imports', () => {
  const edges = new Map<string, Set<string>>(domains.map((domain) => [domain, new Set()]));
  for (const { source, target } of crossings) edges.get(source)!.add(target);
  const state = new Map<string, 'open' | 'done'>();
  const cycles: string[] = [];
  const visit = (domain: string, path: string[]) => {
    if (state.get(domain) === 'done') return;
    if (state.get(domain) === 'open') {
      cycles.push([...path.slice(path.indexOf(domain)), domain].join(' -> '));
      return;
    }
    state.set(domain, 'open');
    for (const next of edges.get(domain)!) visit(next, [...path, domain]);
    state.set(domain, 'done');
  };
  for (const domain of domains) visit(domain, []);
  deepStrictEqual(cycles, []);
});

test('files inside a domain have no circular imports', () => {
  const files = sourceFiles(root).filter((file) => !file.endsWith('/index.ts'));
  const edges = new Map(files.map((file) => [file, imports(file).map(([, to]) => to).filter((to) => files.includes(to))]));
  const state = new Map<string, 'open' | 'done'>();
  const cycles: string[] = [];
  const visit = (file: string, path: string[]) => {
    if (state.get(file) === 'done') return;
    if (state.get(file) === 'open') {
      cycles.push([...path.slice(path.indexOf(file)), file].map((item) => relative(root, item)).join(' -> '));
      return;
    }
    state.set(file, 'open');
    for (const next of edges.get(file)!) visit(next, [...path, file]);
    state.set(file, 'done');
  };
  for (const file of files) visit(file, []);
  deepStrictEqual(cycles, []);
});
