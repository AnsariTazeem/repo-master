// Finds the packages of a repository from its workspace manifests. Only file names and the few manifest
// files are needed, so a repository with no file contents downloaded can be analysed.

export type PackageKind =
  | 'npm'
  | 'pnpm'
  | 'lerna'
  | 'nx'
  | 'go'
  | 'cargo'
  | 'maven'
  | 'gradle'
  | 'python'
  | 'folder';

export interface WorkspacePackage {
  /** Directory of the package, relative to the repository root. */
  path: string;
  /** Name other packages import it by; the folder name when the manifest has none. */
  name: string;
  kind: PackageKind;
  /** Manifest the package was found through, relative to the repository root. */
  manifest: string;
}

export interface DetectInput {
  /** Every file path of the revision. */
  paths: readonly string[];
  /** Text of a file, or undefined when it does not exist or cannot be read. */
  read: (path: string) => Promise<string | undefined>;
}

/** Manifest files `detectPackages` may read; callers can prefetch these. */
export const manifestNames = [
  'package.json',
  'pnpm-workspace.yaml',
  'lerna.json',
  'nx.json',
  'project.json',
  'turbo.json',
  'go.work',
  'go.mod',
  'Cargo.toml',
  'pom.xml',
  'settings.gradle',
  'settings.gradle.kts',
  'pyproject.toml',
];

const join = (directory: string, child: string) => {
  const parts = (directory ? `${directory}/${child}` : child).split('/');
  const out: string[] = [];
  for (const part of parts) {
    if (part === '' || part === '.') continue;
    if (part === '..') out.pop();
    else out.push(part);
  }
  return out.join('/');
};
const parent = (path: string) => (path.includes('/') ? path.slice(0, path.lastIndexOf('/')) : '');
const baseName = (path: string) => path.slice(path.lastIndexOf('/') + 1);

const MAX_GLOBS = 200;
const MAX_GLOB_LENGTH = 300;

/** Linear-time wildcard match of one path segment: `*` any run, `?` one character. */
function matchSegment(pattern: string, text: string): boolean {
  let p = 0;
  let t = 0;
  let star = -1;
  let mark = 0;
  while (t < text.length) {
    if (p < pattern.length && pattern[p] === '*') {
      star = p++;
      mark = t;
    } else if (p < pattern.length && (pattern[p] === '?' || pattern[p] === text[t])) {
      p++;
      t++;
    } else if (star >= 0) {
      p = star + 1;
      t = ++mark;
    } else return false;
  }
  while (p < pattern.length && pattern[p] === '*') p++;
  return p === pattern.length;
}

function matchSegments(pattern: string[], path: string[]): boolean {
  let row = new Array<boolean>(path.length + 1).fill(false);
  row[0] = true;
  for (const part of pattern) {
    const next = new Array<boolean>(path.length + 1).fill(false);
    if (part === '**') {
      let any = false;
      for (let i = 0; i <= path.length; i++) {
        any = any || row[i];
        next[i] = any;
      }
    } else {
      for (let i = 0; i < path.length; i++) if (row[i] && matchSegment(part, path[i])) next[i + 1] = true;
    }
    row = next;
  }
  return row[path.length];
}

function globMatcher(glob: string): ((directory: string) => boolean) | undefined {
  if (glob.length > MAX_GLOB_LENGTH) return undefined;
  const pattern = join('', glob).split('/').filter((part, i, all) => !(part === '**' && all[i - 1] === '**'));
  return (directory) => matchSegments(pattern, directory.split('/'));
}

/** Directories among `candidates` selected by workspace globs; globs starting with `!` remove directories. */
export function matchDirectories(globs: readonly string[], candidates: ReadonlySet<string>): string[] {
  const limited = globs.slice(0, MAX_GLOBS);
  const compile = (list: string[]) => list.map(globMatcher).filter((m): m is (directory: string) => boolean => m !== undefined);
  const include = compile(limited.filter((glob) => !glob.startsWith('!')));
  const exclude = compile(limited.filter((glob) => glob.startsWith('!')).map((glob) => glob.slice(1)));
  return [...candidates]
    .filter((directory) => directory && include.some((m) => m(directory)) && !exclude.some((m) => m(directory)))
    .sort();
}

const quoted = (text: string) => [...text.matchAll(/["']([^"'\n]+)["']/g)].map((match) => match[1]);

function json(text: string | undefined): Record<string, unknown> | undefined {
  if (text === undefined) return undefined;
  try {
    const value: unknown = JSON.parse(text);
    return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
  } catch {
    return undefined;
  }
}
const strings = (value: unknown): string[] => (Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : []);

/** The lines of a TOML section, from its header up to the next section header. */
function tomlSection(text: string, header: string): string | undefined {
  const lines = text.split(/\r?\n/);
  const start = lines.findIndex((line) => line.trim() === `[${header}]`);
  if (start < 0) return undefined;
  const body: string[] = [];
  for (const line of lines.slice(start + 1)) {
    if (/^\s*\[[A-Za-z]/.test(line)) break;
    body.push(line);
  }
  return body.join('\n');
}
function tomlArray(section: string | undefined, key: string): string[] {
  const match = section?.match(new RegExp(`^\\s*${key}\\s*=\\s*\\[([\\s\\S]*?)\\]`, 'm'));
  return match ? quoted(match[1]) : [];
}
function tomlString(section: string | undefined, key: string): string | undefined {
  return section?.match(new RegExp(`^\\s*${key}\\s*=\\s*["']([^"']+)["']`, 'm'))?.[1];
}

/** `packages:` entries of a pnpm workspace file. */
function yamlPackages(text: string): string[] {
  const out: string[] = [];
  let inside = false;
  for (const line of text.split(/\r?\n/)) {
    if (/^packages\s*:/.test(line)) {
      inside = true;
      const inline = line.match(/\[(.*)\]/);
      if (inline) return inline[1].split(',').map((item) => item.trim().replace(/^["']|["']$/g, '')).filter(Boolean);
      continue;
    }
    if (!inside) continue;
    if (/^\S/.test(line) && line.trim() !== '' && !line.startsWith('#')) break;
    const item = line.match(/^\s*-\s*["']?([^"'#]+?)["']?\s*(?:#.*)?$/);
    if (item) out.push(item[1].trim());
  }
  return out;
}

/** Detects the packages of a revision from workspace manifests; top-level folders are the fallback. */
export async function detectPackages({ paths, read }: DetectInput): Promise<WorkspacePackage[]> {
  const files = new Set(paths);
  const directories = new Set<string>();
  for (const path of paths) for (let dir = parent(path); dir && !directories.has(dir); dir = parent(dir)) directories.add(dir);
  const withFile = (name: string) => new Set(paths.filter((path) => baseName(path) === name).map(parent));
  const found = new Map<string, WorkspacePackage>();
  const add = (pkg: WorkspacePackage) => {
    if (pkg.path && !found.has(pkg.path)) found.set(pkg.path, pkg);
  };
  const folderName = (directory: string) => baseName(directory);

  // JavaScript workspaces: package.json, pnpm, lerna.
  const npmDirs = withFile('package.json');
  const jsPackage = async (directory: string, kind: PackageKind, manifest: string) => {
    const name = json(await read(join(directory, 'package.json')))?.name;
    add({ path: directory, name: typeof name === 'string' && name ? name : folderName(directory), kind, manifest });
  };
  const jsGlobs: Array<{ globs: string[]; kind: PackageKind; manifest: string; root: string }> = [];
  for (const root of [...withFile('package.json')].sort()) {
    const manifest = json(await read(join(root, 'package.json')));
    const workspaces = manifest?.workspaces;
    const globs = Array.isArray(workspaces) ? strings(workspaces) : strings((workspaces as { packages?: unknown } | undefined)?.packages);
    if (globs.length) jsGlobs.push({ globs, kind: 'npm', manifest: join(root, 'package.json'), root });
  }
  for (const root of withFile('pnpm-workspace.yaml')) {
    const globs = yamlPackages((await read(join(root, 'pnpm-workspace.yaml'))) ?? '');
    if (globs.length) jsGlobs.push({ globs, kind: 'pnpm', manifest: join(root, 'pnpm-workspace.yaml'), root });
  }
  for (const root of withFile('lerna.json')) {
    const lerna = json(await read(join(root, 'lerna.json')));
    const globs = strings(lerna?.packages);
    jsGlobs.push({ globs: globs.length ? globs : ['packages/*'], kind: 'lerna', manifest: join(root, 'lerna.json'), root });
  }
  for (const { globs, kind, manifest, root } of jsGlobs) {
    const scoped = new Set([...npmDirs].filter((dir) => !root || dir.startsWith(`${root}/`)).map((dir) => (root ? dir.slice(root.length + 1) : dir)));
    for (const relative of matchDirectories(globs.map((glob) => join('', glob)), scoped)) await jsPackage(join(root, relative), kind, manifest);
  }

  // Nx: every project.json directory is a project.
  if (files.has('nx.json') || [...files].some((path) => baseName(path) === 'nx.json')) {
    for (const directory of [...withFile('project.json')].sort()) {
      const name = json(await read(join(directory, 'project.json')))?.name;
      const npmName = typeof name === 'string' && name ? name : undefined;
      add({ path: directory, name: npmName ?? folderName(directory), kind: 'nx', manifest: join(directory, 'project.json') });
    }
    // Package-based Nx workspaces list their packages in package.json only; they are found above.
  }

  // Go workspaces.
  for (const root of withFile('go.work')) {
    const text = (await read(join(root, 'go.work'))) ?? '';
    const used = [...text.matchAll(/^\s*use\s*\(([\s\S]*?)\)/gm)].flatMap((block) => block[1].split(/\r?\n/).map((line) => line.replace(/\/\/.*/, '').trim()).filter(Boolean));
    used.push(...[...text.matchAll(/^\s*use\s+([^\s(][^\s]*)\s*$/gm)].map((match) => match[1]));
    for (const entry of used) {
      const directory = join(root, entry.replace(/^["']|["']$/g, ''));
      const module = (await read(join(directory, 'go.mod')))?.match(/^\s*module\s+(\S+)/m)?.[1];
      add({ path: directory, name: module ?? folderName(directory), kind: 'go', manifest: join(root, 'go.work') });
    }
  }

  // Cargo workspaces.
  for (const root of withFile('Cargo.toml')) {
    const text = await read(join(root, 'Cargo.toml'));
    const workspace = text ? tomlSection(text, 'workspace') : undefined;
    if (workspace === undefined) continue;
    const candidates = new Set([...withFile('Cargo.toml')].filter((dir) => dir.startsWith(root ? `${root}/` : '')));
    const globs = [...tomlArray(workspace, 'members').map((glob) => join(root, glob)), ...tomlArray(workspace, 'exclude').map((glob) => `!${join(root, glob)}`)];
    for (const directory of matchDirectories(globs, candidates)) {
      const name = tomlString(tomlSection((await read(join(directory, 'Cargo.toml'))) ?? '', 'package'), 'name');
      add({ path: directory, name: name ?? folderName(directory), kind: 'cargo', manifest: join(root, 'Cargo.toml') });
    }
  }

  // Maven multi-module builds.
  const visited = new Set<string>();
  const maven = async (directory: string, manifest: string) => {
    if (visited.has(directory)) return;
    visited.add(directory);
    const text = await read(join(directory, 'pom.xml'));
    if (!text) return;
    const modules = [...(text.match(/<modules>([\s\S]*?)<\/modules>/)?.[1] ?? '').matchAll(/<module>\s*([^<\s]+)\s*<\/module>/g)].map((match) => match[1]);
    for (const module of modules) {
      const child = join(directory, module);
      if (!files.has(join(child, 'pom.xml'))) continue;
      const pom = (await read(join(child, 'pom.xml'))) ?? '';
      const artifact = pom.replace(/<parent>[\s\S]*?<\/parent>/, '').match(/<artifactId>\s*([^<\s]+)\s*<\/artifactId>/)?.[1];
      add({ path: child, name: artifact ?? folderName(child), kind: 'maven', manifest: join(directory, 'pom.xml') });
      await maven(child, manifest);
    }
  };
  for (const root of [...withFile('pom.xml')].sort()) if (!root.includes('/') || !found.has(root)) await maven(root, join(root, 'pom.xml'));

  // Gradle multi-project builds.
  for (const file of ['settings.gradle', 'settings.gradle.kts']) {
    for (const root of withFile(file)) {
      const text = (await read(join(root, file))) ?? '';
      const projects = [...text.matchAll(/^\s*include\s*\(?([^\n]*)/gm)].flatMap((match) => quoted(match[1]));
      for (const project of projects) {
        const directory = join(root, project.replace(/^:/, '').replace(/:/g, '/'));
        if (directories.has(directory)) add({ path: directory, name: project.replace(/^:/, '') || folderName(directory), kind: 'gradle', manifest: join(root, file) });
      }
    }
  }

  // Python: every directory with its own project file, plus uv workspace members.
  const pyprojects = [...withFile('pyproject.toml')].sort();
  if (pyprojects.length > 1 || (await Promise.all(pyprojects.map(async (dir) => (await read(join(dir, 'pyproject.toml')))?.includes('[tool.uv.workspace]')))).some(Boolean)) {
    for (const directory of pyprojects) {
      const text = (await read(join(directory, 'pyproject.toml'))) ?? '';
      const name = tomlString(tomlSection(text, 'project'), 'name') ?? tomlString(tomlSection(text, 'tool.poetry'), 'name');
      if (directory && (name || pyprojects.length > 1)) add({ path: directory, name: name ?? folderName(directory), kind: 'python', manifest: join(directory, 'pyproject.toml') });
    }
  }

  if (found.size) return [...found.values()].sort((a, b) => (a.path < b.path ? -1 : 1));
  const top = [...new Set(paths.filter((path) => path.includes('/')).map((path) => path.slice(0, path.indexOf('/'))))].sort();
  return top.map((directory) => ({ path: directory, name: directory, kind: 'folder' as const, manifest: '' }));
}
