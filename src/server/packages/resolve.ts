// Turns import specifiers into dependencies between workspace packages, from package names,
// TypeScript path aliases and project references, and from relative imports that leave a package.
import ts from 'typescript';
import type { WorkspacePackage } from './detect.ts';

export interface TsconfigInfo {
  /** Directory holding the tsconfig file. */
  directory: string;
  /** Text of the file. */
  text: string;
}

export interface PackageResolver {
  /** The package that contains a file. */
  packageOf(file: string): WorkspacePackage | undefined;
  /** The package a specifier written in `file` points at, when it is another workspace package. */
  resolve(file: string, specifier: string): WorkspacePackage | undefined;
  /** Repository paths, without extension, a non-relative specifier written in `file` may name; empty for outside packages. */
  locate(file: string, specifier: string): string[];
  /** Non-relative specifiers, package names and path aliases, that `locate` maps to the given file. */
  specifiersFor(file: string): string[];
  /** Packages a package depends on through TypeScript project references. */
  references(path: string): string[];
}

const normalize = (path: string) => {
  const out: string[] = [];
  for (const part of path.split('/')) {
    if (part === '' || part === '.') continue;
    if (part === '..') out.pop();
    else out.push(part);
  }
  return out.join('/');
};
const dirOf = (path: string) => (path.includes('/') ? path.slice(0, path.lastIndexOf('/')) : '');

interface Alias {
  prefix: string;
  suffix: string;
  wildcard: boolean;
  /** Target directory prefix, repository-relative. */
  target: string;
}

const codeFile = /\.(?:[cm]?[jt]sx?|vue|svelte)$/;

export function createResolver(packages: readonly WorkspacePackage[], tsconfigs: readonly TsconfigInfo[] = []): PackageResolver {
  const byLength = [...packages].sort((a, b) => b.path.length - a.path.length);
  const packageOf = (file: string) => byLength.find((pkg) => file === pkg.path || file.startsWith(`${pkg.path}/`));

  const names = new Map<string, WorkspacePackage>();
  for (const pkg of packages) {
    names.set(pkg.name, pkg);
    names.set(pkg.name.replace(/-/g, '_'), pkg);
  }
  const nameList = [...names.keys()].sort((a, b) => b.length - a.length);

  const aliases: Alias[] = [];
  const references = new Map<string, Set<string>>();
  for (const { directory, text } of tsconfigs) {
    const parsed = ts.parseConfigFileTextToJson('tsconfig.json', text).config as
      | { compilerOptions?: { baseUrl?: string; paths?: Record<string, string[]> }; references?: Array<{ path?: string }> }
      | undefined;
    const options = parsed?.compilerOptions;
    const base = normalize(`${directory}/${options?.baseUrl ?? '.'}`);
    for (const [pattern, targets] of Object.entries(options?.paths ?? {})) {
      const target = targets?.[0];
      if (typeof target !== 'string') continue;
      const star = pattern.indexOf('*');
      const targetStar = target.indexOf('*');
      aliases.push({
        prefix: star < 0 ? pattern : pattern.slice(0, star),
        suffix: star < 0 ? '' : pattern.slice(star + 1),
        wildcard: star >= 0,
        target: normalize(`${base}/${targetStar < 0 ? target : target.slice(0, targetStar)}`),
      });
    }
    const from = packageOf(`${directory}/x`)?.path ?? packageOf(directory)?.path;
    for (const reference of parsed?.references ?? []) {
      if (typeof reference?.path !== 'string') continue;
      const to = packageOf(normalize(`${directory}/${reference.path}`) + '/x');
      if (from && to && to.path !== from) (references.get(from) ?? references.set(from, new Set()).get(from)!).add(to.path);
    }
  }
  aliases.sort((a, b) => b.prefix.length - a.prefix.length);

  const locate = (file: string, specifier: string): string[] => {
    if (specifier.startsWith('.')) return [];
    const alias = aliases.find((candidate) => (candidate.wildcard ? specifier.startsWith(candidate.prefix) && specifier.endsWith(candidate.suffix) : specifier === candidate.prefix));
    if (alias) return [normalize(alias.target + (alias.wildcard ? `/${specifier.slice(alias.prefix.length, specifier.length - alias.suffix.length)}` : ''))];
    const name = nameList.find((candidate) => specifier === candidate || specifier.startsWith(`${candidate}/`));
    if (!name) return [];
    const dir = names.get(name)!.path;
    const sub = specifier.slice(name.length + 1);
    return sub ? [`${dir}/src/${sub}`, `${dir}/${sub}`] : [`${dir}/src/index`, `${dir}/index`, `${dir}/src/main`, `${dir}/lib/index`];
  };

  const specifiersFor = (file: string): string[] => {
    if (!codeFile.test(file)) return [];
    const stem = file.replace(/\.d\.[cm]?ts$/, '').replace(/\.[^./]+$/, '');
    const bases = stem.endsWith('/index') ? [stem, stem.slice(0, -'/index'.length)] : [stem];
    const found = new Set<string>();
    for (const [name, pkg] of names) {
      const entries = [`${pkg.path}/src/index`, `${pkg.path}/index`, `${pkg.path}/src/main`, `${pkg.path}/lib/index`];
      if (entries.some((entry) => bases.includes(entry))) found.add(name);
      for (const base of bases) {
        if (base.startsWith(`${pkg.path}/src/`)) found.add(`${name}/${base.slice(pkg.path.length + 5)}`);
        else if (base.startsWith(`${pkg.path}/`)) found.add(`${name}/${base.slice(pkg.path.length + 1)}`);
      }
    }
    for (const alias of aliases) {
      if (!alias.wildcard) {
        if (file === alias.target || bases.includes(alias.target)) found.add(alias.prefix);
        continue;
      }
      for (const base of [...bases, file]) {
        if (base.startsWith(`${alias.target}/`)) found.add(`${alias.prefix}${base.slice(alias.target.length + 1)}${alias.suffix}`);
      }
    }
    return [...found].sort();
  };

  const resolve = (file: string, specifier: string): WorkspacePackage | undefined => {
    const own = packageOf(file);
    let target: WorkspacePackage | undefined;
    if (specifier.startsWith('.')) {
      target = packageOf(normalize(`${dirOf(file)}/${specifier}`));
    } else {
      const alias = aliases.find(
        (candidate) => (candidate.wildcard ? specifier.startsWith(candidate.prefix) && specifier.endsWith(candidate.suffix) : specifier === candidate.prefix),
      );
      if (alias) target = packageOf(normalize(alias.target + (alias.wildcard ? `/${specifier.slice(alias.prefix.length, specifier.length - alias.suffix.length)}` : '')) + '/x');
      if (!target) {
        const name = nameList.find((candidate) => specifier === candidate || specifier.startsWith(`${candidate}/`) || specifier.startsWith(`${candidate}.`) || specifier.startsWith(`${candidate}::`));
        target = name ? names.get(name) : undefined;
      }
    }
    return target && target !== own ? target : undefined;
  };

  return { packageOf, resolve, locate, specifiersFor, references: (path) => [...(references.get(path) ?? [])] };
}

/** Module specifiers a source file imports. */
export function importSpecifiers(path: string, text: string): string[] {
  const out = new Set<string>();
  const add = (value: string | undefined) => value && out.add(value);
  if (codeFile.test(path)) {
    for (const match of text.matchAll(/(?:\bfrom|\bimport|\brequire\s*\(|\bimport\s*\()\s*['"]([^'"\n]+)['"]/g)) add(match[1]);
  } else if (path.endsWith('.go')) {
    for (const match of text.matchAll(/^\s*(?:import\s+)?(?:[\w.]+\s+)?"([^"\n]+)"\s*$/gm)) add(match[1]);
  } else if (path.endsWith('.py')) {
    for (const match of text.matchAll(/^\s*(?:from\s+([\w.]+)\s+import|import\s+([\w.]+))/gm)) add(match[1] ?? match[2]);
  } else if (path.endsWith('.rs')) {
    for (const match of text.matchAll(/^\s*(?:pub\s+)?(?:use|extern\s+crate)\s+(\w+)/gm)) add(`${match[1]}::`);
  } else if (path.endsWith('.java') || path.endsWith('.kt')) {
    for (const match of text.matchAll(/^\s*import\s+(?:static\s+)?([\w.]+)/gm)) add(match[1]);
  }
  return [...out];
}

export interface PackageEdge {
  from: string;
  to: string;
  /** Imports across this edge. */
  weight: number;
}

/** Counts imports between packages for the given files, keyed by package directory. */
export function packageEdges(files: ReadonlyArray<{ path: string; text: string }>, resolver: PackageResolver): PackageEdge[] {
  const counts = new Map<string, PackageEdge>();
  const bump = (from: string, to: string, by: number) => {
    const key = `${from}\0${to}`;
    const edge = counts.get(key) ?? { from, to, weight: 0 };
    edge.weight += by;
    counts.set(key, edge);
  };
  for (const { path, text } of files) {
    const own = resolver.packageOf(path);
    if (!own) continue;
    for (const specifier of importSpecifiers(path, text)) {
      const target = resolver.resolve(path, specifier);
      if (target) bump(own.path, target.path, 1);
    }
  }
  for (const pkg of new Set(files.map((file) => resolver.packageOf(file.path)?.path))) {
    if (!pkg) continue;
    for (const to of resolver.references(pkg)) if (!counts.has(`${pkg}\0${to}`)) bump(pkg, to, 0);
  }
  return [...counts.values()].sort((a, b) => (a.from + a.to < b.from + b.to ? -1 : 1));
}
