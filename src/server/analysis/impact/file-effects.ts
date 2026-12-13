// What a changed file affects, for the files without symbols: stylesheets, pages, data, manifests, configuration,
// CI and container files, documentation, assets and generated files. Every line comes from the diff, the text of the
// file at either revision, or a reference edge, and carries its source line when it has one.
import { posix } from 'node:path';
import type { ChangedPath } from '../../git/index.ts';
import { type FileKind, fileKind, markupReferences } from '../../indexing/index.ts';
import type { PatchHunk } from '../../merges/index.ts';

export const effectGroups = ['style', 'markup', 'data', 'manifest', 'config', 'ci', 'docs', 'assets', 'generated', 'file-level'] as const;
export type EffectGroup = (typeof effectGroups)[number];

export const effectLabels: Record<EffectGroup, string> = {
  style: 'Styles',
  markup: 'Pages and templates',
  data: 'Data files',
  manifest: 'Manifests and lockfiles',
  config: 'Build and test configuration',
  ci: 'CI and containers',
  docs: 'Documentation',
  assets: 'Assets',
  generated: 'Generated files',
  'file-level': 'Other languages',
};

export interface EffectLine {
  text: string;
  /** File and line that show it, when the line is backed by a source location. */
  path?: string;
  line?: number;
  revision?: string;
}

export interface FileEffect {
  path: string;
  group: EffectGroup;
  kind: FileKind;
  status: ChangedPath['status'];
  /** One sentence on what the change affects. */
  summary: string;
  lines: EffectLine[];
}

export interface EffectSection {
  group: EffectGroup;
  label: string;
  files: FileEffect[];
}

export interface EffectInput {
  file: ChangedPath;
  before?: string;
  after?: string;
  hunks: PatchHunk[];
  /** Blob sizes in bytes, for binary files. */
  sizes?: { before?: number; after?: number };
  /** Evidenced first-hop dependents of the file. */
  dependents: EffectLine[];
  /** Name of the package that owns the file. */
  owner?: string;
  /** Other changed paths of the same merge. */
  changedPaths: readonly string[];
  /** Text of code files that use a class name, found for stylesheets. */
  classUsers?: EffectLine[];
  /** Lockfiles changed next to a manifest, with their text at both sides. */
  lockfiles?: Array<{ path: string; before?: string; after?: string }>;
  revision: { before: string; landed: string };
}

const lower = (path: string) => path.toLowerCase();
const base = (path: string) => posix.basename(lower(path));
const manifestNames = /^(?:package\.json|cargo\.toml|go\.mod|pyproject\.toml|pipfile|gemfile|composer\.json|pom\.xml|build\.gradle(?:\.kts)?|settings\.gradle(?:\.kts)?|requirements[\w.-]*\.txt|pnpm-workspace\.yaml|lerna\.json|nx\.json|go\.work|setup\.py|setup\.cfg)$/;
const compilerConfigs = /^(?:ts|js)config(?:\.[\w-]+)?\.json$/;
const toolConfigs = /^(?:(?:vite|vitest|webpack|rollup|esbuild|tsup|babel|jest|playwright|eslint|prettier|tailwind|postcss|next|nuxt|svelte|astro|karma|cypress)\.config\.[cm]?[jt]s|\.babelrc(?:\.\w+)?|\.eslintrc(?:\.\w+)?|\.prettierrc(?:\.\w+)?|babel\.config\.json)$/;
const ciFile = /(?:^|\/)(?:\.github\/workflows\/|\.circleci\/|\.gitlab-ci\.ya?ml$|\.buildkite\/|azure-pipelines\.ya?ml$|jenkinsfile$)/i;
const containerFile = /^(?:dockerfile(?:\.[\w.-]+)?|[\w.-]+\.dockerfile|(?:docker-)?compose(?:\.[\w.-]+)?\.ya?ml)$/;

/** Which per-kind section a changed path belongs to. */
export function effectGroup(path: string): EffectGroup | undefined {
  const kind = fileKind(path);
  const name = base(path);
  if (kind === 'generated') return 'generated';
  if (kind === 'docs') return 'docs';
  if (kind === 'assets') return 'assets';
  if (kind === 'style') return 'style';
  if (kind === 'markup') return 'markup';
  if (kind === 'code-other') return 'file-level';
  if (ciFile.test(lower(path)) || containerFile.test(name)) return 'ci';
  if (toolConfigs.test(name) || compilerConfigs.test(name)) return 'config';
  if (kind === 'code-indexed') return undefined;
  if (manifestNames.test(name)) return 'manifest';
  return 'data';
}

const compare = (left: string, right: string) => (left < right ? -1 : left > right ? 1 : 0);
const unique = (items: Iterable<string>) => [...new Set(items)];
const names = (items: readonly string[], limit = 12) =>
  items.length > limit ? `${items.slice(0, limit).join(', ')} and ${items.length - limit} more` : items.join(', ');
const count = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`;

interface Changed {
  line: number;
  text: string;
  side: 'added' | 'removed';
}

function changedLines(hunks: readonly PatchHunk[]): Changed[] {
  return hunks.flatMap((hunk) =>
    hunk.lines.flatMap((line): Changed[] =>
      line.kind === 'add' ? [{ line: line.newLine!, text: line.text, side: 'added' }] : line.kind === 'remove' ? [{ line: line.oldLine!, text: line.text, side: 'removed' }] : [],
    ),
  );
}

/** The innermost selector (or at-rule) around each line of a stylesheet, by 1-based line number. */
export function selectorsByLine(text: string): Map<number, string> {
  const clean = text.replace(/\/\*[\s\S]*?\*\//g, (match) => match.replace(/[^\n]/g, ' '));
  const result = new Map<number, string>();
  const stack: string[] = [];
  let prelude = '';
  let line = 1;
  let seenOnLine = false;
  const note = (value: string | undefined) => {
    if (value !== undefined && !result.has(line)) result.set(line, value);
  };
  const innermost = () => [...stack].reverse().find((entry) => !entry.startsWith('@')) ?? stack[stack.length - 1];
  for (const char of clean) {
    if (char === '\n') {
      line += 1;
      seenOnLine = false;
      prelude = prelude.trim() ? `${prelude} ` : '';
      continue;
    }
    if (!seenOnLine && char.trim()) {
      seenOnLine = true;
      note(innermost());
    }
    if (char === '{') {
      const selector = prelude.trim().replace(/\s+/g, ' ');
      stack.push(selector);
      result.set(line, innermost() ?? selector);
      prelude = '';
    } else if (char === '}') {
      stack.pop();
      prelude = '';
    } else if (char === ';') prelude = '';
    else prelude += char;
  }
  return result;
}

/** Selectors that contain changed lines of a stylesheet, from the hunks and the text at both revisions. */
export function changedSelectors(before: string | undefined, after: string | undefined, hunks: readonly PatchHunk[]): string[] {
  const sides = { added: selectorsByLine(after ?? ''), removed: selectorsByLine(before ?? '') };
  return unique(changedLines(hunks).flatMap((entry) => sides[entry.side].get(entry.line) ?? []).filter(Boolean)).sort(compare);
}

/** Class names written in selectors. */
export const classNamesOf = (selectors: readonly string[]) =>
  unique(selectors.flatMap((selector) => [...selector.matchAll(/\.(-?[_a-zA-Z][\w-]*)/g)].map((match) => match[1]))).sort(compare);

function styleEffect({ before, after, hunks, dependents, classUsers }: EffectInput): Pick<FileEffect, 'summary' | 'lines'> {
  const changed = changedLines(hunks);
  const selectors = changedSelectors(before, after, hunks);
  const properties = unique(changed.flatMap((entry) => [...entry.text.matchAll(/(--[\w-]+)\s*:/g)].map((match) => match[1]))).sort(compare);
  const lines: EffectLine[] = [];
  if (selectors.length) lines.push({ text: `Changed selectors: ${names(selectors)}` });
  if (properties.length) lines.push({ text: `Changed custom properties: ${names(properties)}` });
  lines.push(...dependents, ...(classUsers ?? []));
  const users = dependents.length;
  return {
    summary: users ? `Styles ${count(users, 'file')} that import or link this stylesheet` : 'No file that imports or links this stylesheet was found in the indexed files',
    lines,
  };
}

function markupEffect({ before, after, hunks, dependents }: EffectInput): Pick<FileEffect, 'summary' | 'lines'> {
  const changed = changedLines(hunks);
  const ids = unique(changed.flatMap((entry) => [...entry.text.matchAll(/\bid\s*=\s*["']([^"']+)["']/g)].map((match) => match[1]))).sort(compare);
  const fields = unique(
    changed.flatMap((entry) =>
      /<(?:input|select|textarea|button)\b/i.test(entry.text) ? [...entry.text.matchAll(/\bname\s*=\s*["']([^"']+)["']/g)].map((match) => match[1]) : [],
    ),
  ).sort(compare);
  const lines: EffectLine[] = [];
  if (ids.length) lines.push({ text: `Changed element ids: ${names(ids)}` });
  if (fields.length) lines.push({ text: `Changed form fields: ${names(fields)}` });
  const loaded = after ?? before;
  const verbs: Record<string, string> = { 'html-scripts': 'Loads script', 'html-styles': 'Loads stylesheet', 'html-assets': 'Loads', 'html-links': 'Links to' };
  for (const reference of loaded ? markupReferences(loaded) : []) {
    lines.push({ text: `${verbs[reference.kind]} ${reference.specifier}`, line: reference.span.startLine });
  }
  lines.push(...dependents);
  return {
    summary: dependents.length ? `Linked from ${count(dependents.length, 'file')}` : 'No file that links to this page was found in the indexed files',
    lines,
  };
}

const parseJson = (text: string | undefined): Record<string, unknown> | undefined => {
  if (text === undefined) return undefined;
  try {
    const stripped = text.replace(/^\uFEFF/, '').replace(/("(?:[^"\\]|\\.)*")|\/\/[^\n]*|\/\*[\s\S]*?\*\//g, (_, string: string | undefined) => string ?? '').replace(/,(\s*[}\]])/g, '$1');
    const value = JSON.parse(stripped) as unknown;
    return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
  } catch {
    return undefined;
  }
};

/** Child blocks of a mapping in YAML-like text, by key, found by indentation. */
export function yamlChildren(text: string | undefined, path: readonly string[] = []): Map<string, string> {
  const children = new Map<string, string>();
  if (text === undefined) return children;
  const lines = text.split('\n');
  let start = 0;
  let indent = -1;
  let end = lines.length;
  for (const key of path) {
    let found = -1;
    for (let index = start; index < end; index += 1) {
      const match = /^( *)([^\s#][^:]*):/.exec(lines[index]);
      if (match && match[1].length > indent && match[2].replace(/^["']|["']$/g, '') === key) {
        found = index;
        indent = match[1].length;
        break;
      }
    }
    if (found < 0) return children;
    start = found + 1;
    let stop = start;
    while (stop < end && (!lines[stop].trim() || lines[stop].trim().startsWith('#') || /^ */.exec(lines[stop])![0].length > indent)) stop += 1;
    end = stop;
  }
  let childIndent = -1;
  let current: string | undefined;
  const block: string[] = [];
  const flush = () => {
    if (current !== undefined) children.set(current, block.join('\n').trimEnd());
    block.length = 0;
  };
  for (let index = start; index < end; index += 1) {
    const line = lines[index];
    if (!line.trim() || line.trim().startsWith('#')) {
      if (current !== undefined) block.push(line);
      continue;
    }
    const spaces = /^ */.exec(line)![0].length;
    if (childIndent < 0) childIndent = spaces;
    const key = spaces === childIndent ? /^ *(?:"([^"]+)"|'([^']+)'|([^\s#:][^:]*?))\s*(?::|=)/.exec(line) : null;
    if (key) {
      flush();
      current = key[1] ?? key[2] ?? key[3];
    }
    if (current !== undefined) block.push(line);
  }
  flush();
  return children;
}

interface MapDiff {
  added: string[];
  removed: string[];
  changed: string[];
}

function diffMaps(before: ReadonlyMap<string, string>, after: ReadonlyMap<string, string>): MapDiff {
  return {
    added: [...after.keys()].filter((key) => !before.has(key)).sort(compare),
    removed: [...before.keys()].filter((key) => !after.has(key)).sort(compare),
    changed: [...after.keys()].filter((key) => before.has(key) && before.get(key) !== after.get(key)).sort(compare),
  };
}

const describeDiff = (label: string, diff: MapDiff): EffectLine[] =>
  [
    ...(diff.added.length ? [{ text: `${label} added: ${names(diff.added)}` }] : []),
    ...(diff.removed.length ? [{ text: `${label} removed: ${names(diff.removed)}` }] : []),
    ...(diff.changed.length ? [{ text: `${label} changed: ${names(diff.changed)}` }] : []),
  ];

/** Top-level keys of a data file with a comparable text for each value. */
function topLevel(path: string, text: string | undefined): Map<string, string> {
  const extension = posix.extname(lower(path));
  if (extension === '.yml' || extension === '.yaml' || extension === '.toml') return yamlChildren(text);
  const parsed = parseJson(text);
  return new Map(Object.entries(parsed ?? {}).map(([key, value]) => [key, JSON.stringify(value)]));
}

function dataEffect(input: EffectInput): Pick<FileEffect, 'summary' | 'lines'> {
  const diff = diffMaps(topLevel(input.file.path, input.before), topLevel(input.file.path, input.after));
  const lines = [...describeDiff('Top-level keys', diff), ...input.dependents];
  return {
    summary: input.dependents.length ? `Read by ${count(input.dependents.length, 'file')} of code` : 'No code in the indexed files imports this data file',
    lines,
  };
}

const dependencySections = ['dependencies', 'devDependencies', 'peerDependencies', 'optionalDependencies'] as const;

interface DependencyChange {
  name: string;
  from?: string;
  to?: string;
  dev: boolean;
}

function dependencyMap(manifest: Record<string, unknown> | undefined) {
  const result = new Map<string, { version: string; dev: boolean }>();
  for (const section of dependencySections) {
    const entries = manifest?.[section];
    if (!entries || typeof entries !== 'object') continue;
    for (const [name, version] of Object.entries(entries as Record<string, unknown>)) {
      if (!result.has(name) || section !== 'devDependencies') result.set(name, { version: String(version), dev: section === 'devDependencies' });
    }
  }
  return result;
}

/** Dependencies of a package.json that were added, removed or moved to another version. */
export function dependencyChanges(before: string | undefined, after: string | undefined): DependencyChange[] {
  const left = dependencyMap(parseJson(before));
  const right = dependencyMap(parseJson(after));
  const changes: DependencyChange[] = [];
  for (const name of unique([...left.keys(), ...right.keys()]).sort(compare)) {
    const from = left.get(name);
    const to = right.get(name);
    if (from?.version === to?.version && from?.dev === to?.dev) continue;
    changes.push({ name, ...(from ? { from: from.version } : {}), ...(to ? { to: to.version } : {}), dev: (to ?? from)!.dev });
  }
  return changes;
}

const describeChange = (change: DependencyChange) => {
  const scope = change.dev ? 'dev' : 'runtime';
  if (change.from === undefined) return `Added ${change.name} ${change.to} (${scope})`;
  if (change.to === undefined) return `Removed ${change.name} ${change.from} (${scope})`;
  return `Changed ${change.name} from ${change.from} to ${change.to} (${scope})`;
};

const lineOf = (text: string | undefined, needle: string) => {
  const index = text?.split('\n').findIndex((line) => line.includes(needle)) ?? -1;
  return index < 0 ? undefined : index + 1;
};

function manifestEffect(input: EffectInput): Pick<FileEffect, 'summary' | 'lines'> {
  const name = base(input.file.path);
  const lines: EffectLine[] = [];
  const owner = input.owner ? `package ${input.owner}` : 'the repository root';
  if (name === 'package.json' || name === 'composer.json') {
    for (const change of dependencyChanges(input.before, input.after)) {
      lines.push({ text: describeChange(change), path: input.file.path, line: lineOf(change.to === undefined ? input.before : input.after, `"${change.name}"`), revision: change.to === undefined ? input.revision.before : input.revision.landed });
    }
    const scripts = (text: string | undefined) => new Map(Object.entries((parseJson(text)?.scripts as Record<string, unknown> | undefined) ?? {}).map(([key, value]) => [key, String(value)]));
    lines.push(...describeDiff('Scripts', diffMaps(scripts(input.before), scripts(input.after))));
  } else {
    lines.push(...describeDiff('Entries', diffMaps(manifestEntries(name, input.before), manifestEntries(name, input.after))));
  }
  for (const lockfile of input.lockfiles ?? []) {
    for (const line of lockfileEffect({ ...input, file: { ...input.file, path: lockfile.path }, before: lockfile.before, after: lockfile.after })) lines.push({ ...line, text: `${posix.basename(lockfile.path)}: ${line.text}` });
  }
  return { summary: `Changes the manifest of ${owner}`, lines };
}

/** Name-to-version entries of the line-based dependency manifests. */
function manifestEntries(name: string, text: string | undefined): Map<string, string> {
  const entries = new Map<string, string>();
  for (const raw of text?.split('\n') ?? []) {
    const line = raw.trim();
    let match: RegExpExecArray | null = null;
    if (name === 'go.mod') match = /^(?:require\s+)?([\w./~-]+\.[\w./~-]+)\s+(v[\w.+-]+)/.exec(line);
    else if (name.startsWith('requirements')) match = /^([A-Za-z0-9_.-]+)\s*(?:[=<>~!]=?\s*([^\s;#]+))?/.exec(line);
    else if (name === 'cargo.toml') match = /^([A-Za-z0-9_-]+)\s*=\s*(?:"([^"]+)"|\{[^}]*version\s*=\s*"([^"]+)")/.exec(line);
    if (match && !line.startsWith('#')) entries.set(match[1], match[2] ?? match[3] ?? '');
  }
  return entries;
}

/** Resolved packages of a lockfile as name to versions, or undefined when the format is not read. */
export function lockEntries(path: string, text: string | undefined): Map<string, Set<string>> | undefined {
  if (text === undefined) return new Map();
  const name = base(path);
  const result = new Map<string, Set<string>>();
  const add = (pkg: string, version: string) => result.set(pkg, (result.get(pkg) ?? new Set()).add(version));
  if (name === 'package-lock.json' || name === 'npm-shrinkwrap.json') {
    const parsed = parseJson(text) as { packages?: Record<string, { version?: string }>; dependencies?: Record<string, { version?: string; dependencies?: unknown }> } | undefined;
    if (parsed?.packages) {
      for (const [key, value] of Object.entries(parsed.packages)) {
        const marker = key.lastIndexOf('node_modules/');
        if (marker >= 0 && value.version) add(key.slice(marker + 'node_modules/'.length), value.version);
      }
    } else {
      const walk = (dependencies: Record<string, { version?: string; dependencies?: unknown }> | undefined) => {
        for (const [pkg, value] of Object.entries(dependencies ?? {})) {
          if (value.version) add(pkg, value.version);
          walk(value.dependencies as typeof dependencies);
        }
      };
      walk(parsed?.dependencies);
    }
    return result;
  }
  if (name === 'yarn.lock') {
    let current: string[] = [];
    for (const line of text.split('\n')) {
      if (/^\S/.test(line) && !line.startsWith('#') && line.trim().endsWith(':')) {
        current = line.replace(/:$/, '').split(',').map((part) => /^"?(@?[^@"]+)@/.exec(part.trim())?.[1] ?? '').filter(Boolean);
      } else {
        const version = /^\s+version:?\s+"?([^"\s]+)"?/.exec(line)?.[1];
        if (version) for (const pkg of current) add(pkg, version);
      }
    }
    return result;
  }
  if (name === 'pnpm-lock.yaml') {
    for (const line of text.split('\n')) {
      const match = /^ {2}'?\/?(@?[^@\s'(]+)@([^:'()\s]+)[^:]*'?:\s*$/.exec(line) ?? /^ {2}'?\/(@?[^@\s'/][^'\s]*?)\/([^/:'\s]+)'?:\s*$/.exec(line);
      if (match) add(match[1], match[2]);
    }
    return result;
  }
  if (name === 'cargo.lock') {
    for (const match of text.matchAll(/\[\[package\]\]\s*\nname = "([^"]+)"\s*\nversion = "([^"]+)"/g)) add(match[1], match[2]);
    return result;
  }
  if (name === 'go.sum') {
    for (const line of text.split('\n')) {
      const match = /^(\S+) (v[^\s/]+)(?:\/go\.mod)? /.exec(line);
      if (match) add(match[1], match[2]);
    }
    return result;
  }
  return undefined;
}

function lockfileEffect(input: EffectInput): EffectLine[] {
  const before = lockEntries(input.file.path, input.before);
  const after = lockEntries(input.file.path, input.after);
  if (!before || !after) return [{ text: 'Lockfile changed; its format is not read' }];
  const keys = unique([...before.keys(), ...after.keys()]);
  let added = 0;
  let removed = 0;
  let moved = 0;
  for (const key of keys) {
    const left = [...(before.get(key) ?? [])].sort().join(',');
    const right = [...(after.get(key) ?? [])].sort().join(',');
    if (left === right) continue;
    if (!left) added += 1;
    else if (!right) removed += 1;
    else moved += 1;
  }
  const total = added + removed + moved;
  return [{ text: `${count(total, 'resolved package')} changed (${added} added, ${removed} removed, ${moved} on another version)` }];
}

function configEffect(input: EffectInput): Pick<FileEffect, 'summary' | 'lines'> {
  const lines: EffectLine[] = [];
  const keys = (text: string | undefined) => {
    const parsed = parseJson(text);
    return new Map(Object.entries((parsed?.compilerOptions as Record<string, unknown> | undefined) ?? {}).map(([key, value]) => [key, JSON.stringify(value)]));
  };
  if (compilerConfigs.test(base(input.file.path))) lines.push(...describeDiff('Compiler options', diffMaps(keys(input.before), keys(input.after))));
  lines.push(...input.dependents);
  const owner = input.owner ? `package ${input.owner}` : 'the repository root';
  return { summary: `Affects the build and tests of ${owner}`, lines };
}

/** Items of a YAML list under a job, labelled by their name, action or first command. */
function stepsOf(block: string | undefined): Map<string, string> {
  const steps = new Map<string, string>();
  const text = block?.split('\n') ?? [];
  const start = text.findIndex((line) => /^\s*steps:\s*$/.test(line));
  if (start < 0) return steps;
  const itemIndent = /^\s*/.exec(text.slice(start + 1).find((line) => /^\s*-\s/.test(line)) ?? '')?.[0].length ?? 0;
  let item: string[] = [];
  const flush = () => {
    if (!item.length) return;
    const body = item.join('\n');
    const label = /\bname:\s*(.+)/.exec(body)?.[1] ?? /\buses:\s*(\S+)/.exec(body)?.[1] ?? /\brun:\s*[|>]?\s*(.*)/.exec(body)?.[1] ?? item[0].trim();
    steps.set(label.trim().replace(/^["']|["']$/g, ''), body);
    item = [];
  };
  for (const line of text.slice(start + 1)) {
    if (line.trim() && /^\s*/.exec(line)![0].length < itemIndent) break;
    if (new RegExp(`^ {${itemIndent}}- `).test(line)) flush();
    item.push(line);
  }
  flush();
  return steps;
}

function ciEffect(input: EffectInput): Pick<FileEffect, 'summary' | 'lines'> {
  const name = base(input.file.path);
  const lines: EffectLine[] = [];
  if (containerFile.test(name) && !name.includes('compose')) {
    const instructions = (text: string | undefined) =>
      (text ?? '').replace(/\\\n/g, ' ').split('\n').map((line) => line.trim().replace(/\s+/g, ' ')).filter((line) => /^[A-Za-z]+\s/.test(line) && !line.startsWith('#'));
    const left = instructions(input.before);
    const right = instructions(input.after);
    for (const line of right.filter((entry) => !left.includes(entry))) lines.push({ text: `Added instruction: ${line}`, path: input.file.path, line: lineOf(input.after, line.split(' ')[1] ?? line) });
    for (const line of left.filter((entry) => !right.includes(entry))) lines.push({ text: `Removed instruction: ${line}` });
    return { summary: 'Changes how the container image is built', lines: lines.slice(0, 20) };
  }
  if (name.includes('compose')) {
    lines.push(...describeDiff('Services', diffMaps(yamlChildren(input.before, ['services']), yamlChildren(input.after, ['services']))));
    return { summary: 'Changes the services that run together', lines };
  }
  const jobs = { before: yamlChildren(input.before, ['jobs']), after: yamlChildren(input.after, ['jobs']) };
  const diff = diffMaps(jobs.before, jobs.after);
  lines.push(...describeDiff('Jobs', diff));
  for (const job of diff.changed) {
    const steps = diffMaps(stepsOf(jobs.before.get(job)), stepsOf(jobs.after.get(job)));
    lines.push(...describeDiff(`Steps of ${job}`, steps));
  }
  return { summary: 'Changes which jobs and steps run in CI', lines };
}

function docsEffect({ before, after, hunks }: EffectInput): Pick<FileEffect, 'summary' | 'lines'> {
  const headingsOf = (text: string | undefined) => {
    const byLine = new Map<number, string>();
    let current: string | undefined;
    let fenced = false;
    (text ?? '').split('\n').forEach((line, index) => {
      if (/^\s*(```|~~~)/.test(line)) fenced = !fenced;
      const match = !fenced ? /^(#{1,6})\s+(.+?)\s*#*\s*$/.exec(line) : null;
      if (match) current = match[2];
      if (current !== undefined) byLine.set(index + 1, current);
    });
    return byLine;
  };
  const sides = { added: headingsOf(after), removed: headingsOf(before) };
  const headings = unique(changedLines(hunks).flatMap((entry) => sides[entry.side].get(entry.line) ?? [])).sort(compare);
  return {
    summary: 'Documentation only; no runtime effect',
    lines: headings.length ? [{ text: `Changed headings: ${names(headings)}` }] : [],
  };
}

const sizeText = (bytes: number | undefined) => (bytes === undefined ? 'none' : bytes < 1024 ? `${bytes} B` : `${Math.round((bytes / 1024) * 10) / 10} KiB`);

function assetEffect(input: EffectInput): Pick<FileEffect, 'summary' | 'lines'> {
  const lines: EffectLine[] = [{ text: `Size ${sizeText(input.sizes?.before)} -> ${sizeText(input.sizes?.after)}` }, ...input.dependents];
  return {
    summary: input.dependents.length ? `Used by ${count(input.dependents.length, 'file')}` : 'No file that references this asset was found in the indexed files',
    lines,
  };
}

/** The changed path that produced a generated file, when it is part of the same merge. */
export function generatedFrom(path: string, changedPaths: readonly string[]): string | undefined {
  const changed = new Set(changedPaths);
  const directory = posix.dirname(path);
  const name = posix.basename(path);
  const sibling = (file: string) => posix.join(directory, file);
  const lockSources: Record<string, string[]> = {
    'package-lock.json': ['package.json'], 'npm-shrinkwrap.json': ['package.json'], 'yarn.lock': ['package.json'],
    'pnpm-lock.yaml': ['package.json', 'pnpm-workspace.yaml'], 'bun.lock': ['package.json'], 'bun.lockb': ['package.json'],
    'Cargo.lock': ['Cargo.toml'], 'go.sum': ['go.mod'], 'poetry.lock': ['pyproject.toml'], 'Pipfile.lock': ['Pipfile'],
    'Gemfile.lock': ['Gemfile'], 'composer.lock': ['composer.json'],
  };
  const candidates: string[] = (lockSources[name] ?? []).map(sibling);
  if (name.endsWith('.snap')) {
    const stem = name.slice(0, -'.snap'.length);
    candidates.push(posix.join(posix.basename(directory) === '__snapshots__' ? posix.dirname(directory) : directory, stem));
  }
  if (/\.min\.(?:js|css)$/.test(name)) candidates.push(sibling(name.replace('.min.', '.')));
  if (name.endsWith('.map')) candidates.push(sibling(name.slice(0, -4)), sibling(name.slice(0, -4).replace('.min.', '.')));
  const generatedStem = /^(.*)\.pb\.(?:go|ts)$/.exec(name);
  if (generatedStem) candidates.push(sibling(`${generatedStem[1]}.proto`));
  const marked = /^(.*?)(?:\.generated|_generated|\.gen|_gen)(\.[^.]+)$/.exec(name);
  if (marked) candidates.push(sibling(marked[1] + marked[2]));
  return candidates.find((candidate) => changed.has(candidate));
}

function generatedEffect(input: EffectInput): Pick<FileEffect, 'summary' | 'lines'> {
  const source = generatedFrom(input.file.path, input.changedPaths);
  const lines: EffectLine[] = [];
  if (lockEntries(input.file.path, '') !== undefined) lines.push(...lockfileEffect(input));
  return {
    summary: source ? `Generated from ${source}, which changed in this merge` : 'Generated; the source that produced it did not change in this merge',
    lines,
  };
}

/** The per-kind lines for one changed file. Code files with symbols have none unless they are build configuration. */
export function describeFileEffect(input: EffectInput): FileEffect | undefined {
  const group = effectGroup(input.file.path);
  if (!group) return undefined;
  const analyzers: Record<EffectGroup, (input: EffectInput) => Pick<FileEffect, 'summary' | 'lines'>> = {
    style: styleEffect,
    markup: markupEffect,
    data: dataEffect,
    manifest: manifestEffect,
    config: configEffect,
    ci: ciEffect,
    docs: docsEffect,
    assets: assetEffect,
    generated: generatedEffect,
    'file-level': () => ({ summary: 'Listed at file level', lines: [] }),
  };
  return { path: input.file.path, group, kind: fileKind(input.file.path), status: input.file.status, ...analyzers[group](input) };
}

/** Effects grouped by section, in reading order. A manifest line for a lockfile change is added to the manifest of its directory. */
export function groupEffects(effects: readonly FileEffect[]): EffectSection[] {
  return effectGroups
    .map((group) => ({ group, label: effectLabels[group], files: effects.filter((effect) => effect.group === group).sort((left, right) => compare(left.path, right.path)) }))
    .filter((section) => section.files.length > 0);
}
