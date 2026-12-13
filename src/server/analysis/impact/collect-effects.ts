// Gathers what the per-kind effect lines need: file text at both revisions, patches, blob sizes, the owning package
// and the code that uses a changed class name. Everything is read from the pinned revisions and stays within the
// files the index scope already fetched.
import { type ChangedPath, runGit } from '../../git/index.ts';
import { type GraphStore, fileKind, isSourcePath, readRevisionBlobs } from '../../indexing/index.ts';
import { readFilePatch, type PatchHunk } from '../../merges/index.ts';
import { loadWorkspace } from '../../packages/index.ts';
import {
  classNamesOf,
  changedSelectors,
  describeFileEffect,
  effectGroup,
  generatedFrom,
  groupEffects,
  lockEntries,
  type EffectInput,
  type EffectLine,
  type EffectSection,
  type FileEffect,
} from './file-effects.ts';

/** The part of an impact finding the effect lines read. */
interface EffectFinding {
  changed: { path: string };
  traversal: string;
  dependents: Array<{
    hops: number;
    path: Array<{ kind: string; path: string; revision: string; span: { startLine: number }; from: { kind: string; name: string } }>;
  }>;
}

const verbs: Record<string, string> = {
  imports: 'Imported by',
  requires: 'Required by',
  'lazy-imports': 'Lazily imported by',
  reexports: 'Re-exported by',
  calls: 'Used by',
  renders: 'Rendered by',
  references: 'Referenced by',
  'asset-urls': 'Loaded by',
  'css-imports': 'Imported by stylesheet',
  'css-urls': 'Used by stylesheet',
  'html-scripts': 'Loaded as a script by',
  'html-styles': 'Linked as a stylesheet by',
  'html-assets': 'Used by page',
  'html-links': 'Linked from',
};

const maxLines = 15;
const maxClassUsers = 10;
const maxSearchFiles = 400;

/** First-hop dependents of a changed file, each with the line of its reference. */
function dependentLines(findings: readonly EffectFinding[], path: string): EffectLine[] {
  const seen = new Set<string>();
  const lines: EffectLine[] = [];
  for (const finding of findings) {
    if (finding.changed.path !== path || finding.traversal !== 'indexed') continue;
    for (const dependent of finding.dependents) {
      const step = dependent.path[0];
      if (dependent.hops > 1 || !step) continue;
      const key = `${step.path}:${step.span.startLine}`;
      if (seen.has(key)) continue;
      seen.add(key);
      const symbol = step.from.kind === 'file' ? '' : ` (${step.from.name})`;
      lines.push({ text: `${verbs[step.kind] ?? 'Used by'} ${step.path}${symbol}`, path: step.path, line: step.span.startLine, revision: step.revision });
    }
  }
  return lines.slice(0, maxLines);
}

const textOf = async (repository: string, commit: string, paths: string[]) => {
  try {
    return new Map((await readRevisionBlobs(repository, commit, paths)).filter((blob) => blob.text !== undefined).map((blob) => [blob.path, blob.text!]));
  } catch {
    return new Map<string, string>();
  }
};

const sizeAt = async (repository: string, commit: string, path: string) => {
  try {
    const size = Number((await runGit(repository, ['cat-file', '-s', `${commit}:${path}`])).toString('utf8').trim());
    return Number.isFinite(size) ? size : undefined;
  } catch {
    return undefined;
  }
};

const escape = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** Code that uses a changed class name: importers for a CSS module, otherwise indexed code with the class as a string. */
async function classUsers(
  repository: string,
  commit: string,
  graph: GraphStore | undefined,
  repositoryId: string,
  stylesheet: string,
  classes: readonly string[],
  importers: readonly string[],
): Promise<EffectLine[]> {
  if (!classes.length) return [];
  const module = /\.module\.[a-z]+$/i.test(stylesheet);
  let candidates = importers;
  if (!module) {
    candidates = graph
      ? graph
          .readNodes({ repository: repositoryId, commit }, { limit: 20000 })
          .filter((node) => node.kind === 'file' && (isSourcePath(node.path) || fileKind(node.path) === 'markup'))
          .map((node) => node.path)
          .slice(0, maxSearchFiles)
      : [];
  }
  const texts = await textOf(repository, commit, [...new Set(candidates)]);
  const context = /\b(?:class|className|classList|clsx|classnames|cn|styles?|cx)\b/;
  const lines: EffectLine[] = [];
  for (const [path, text] of [...texts].sort(([left], [right]) => (left < right ? -1 : 1))) {
    const rows = text.split('\n');
    for (const name of classes) {
      const word = new RegExp(module ? `(?:\\.${escape(name)}\\b|\\[['"]${escape(name)}['"]\\])` : `(?<![\\w-])${escape(name)}(?![\\w-])`);
      const index = rows.findIndex((row) => word.test(row) && (module || context.test(row)));
      if (index >= 0 && lines.length < maxClassUsers) {
        lines.push({ text: `Class ${name} used in ${path}`, path, line: index + 1, revision: commit });
      }
    }
  }
  return lines;
}

export interface EffectContext {
  repositoryPath: string;
  repository: string;
  before: string;
  landed: string;
  files: readonly ChangedPath[];
  findings: readonly EffectFinding[];
  graph?: GraphStore;
}

/** Per-kind effects for every changed file that has no symbols to analyze, grouped into sections. */
export async function collectFileEffects(context: EffectContext): Promise<EffectSection[]> {
  const { repositoryPath, before, landed, files, findings } = context;
  const changedPaths = files.map((file) => file.path);
  const targets = files.filter((file) => effectGroup(file.path) !== undefined);
  if (!targets.length) return [];

  const lockfiles = targets.filter((file) => effectGroup(file.path) === 'generated' && lockEntries(file.path, '') !== undefined);
  const needsText = (file: ChangedPath) => {
    const group = effectGroup(file.path);
    return group !== 'assets' && group !== 'file-level' && (group !== 'generated' || lockfiles.includes(file));
  };
  const wanted = targets.filter(needsText);
  const texts = {
    before: await textOf(repositoryPath, before, wanted.filter((file) => file.status !== 'A').map((file) => file.path)),
    after: await textOf(repositoryPath, landed, wanted.filter((file) => file.status !== 'D').map((file) => file.path)),
  };

  let workspace: Awaited<ReturnType<typeof loadWorkspace>> | undefined;
  const packageNameAt = async (directory: string) => {
    const path = directory ? `${directory}/package.json` : 'package.json';
    const text = (await textOf(repositoryPath, landed, [path])).get(path);
    try {
      const name = (JSON.parse(text ?? '{}') as { name?: unknown }).name;
      return typeof name === 'string' ? name : undefined;
    } catch {
      return undefined;
    }
  };
  const ownerOf = async (path: string) => {
    if (!['manifest', 'config'].includes(effectGroup(path) ?? '')) return undefined;
    try {
      workspace ??= await loadWorkspace(repositoryPath, landed);
      const known = workspace.resolver.packageOf(path)?.name;
      if (known) return known;
    } catch {
      // Fall back to the nearest package.json.
    }
    for (let directory = path.includes('/') ? path.slice(0, path.lastIndexOf('/')) : ''; ; directory = directory.includes('/') ? directory.slice(0, directory.lastIndexOf('/')) : '') {
      const name = await packageNameAt(directory);
      if (name || !directory) return name;
    }
  };

  const effects: FileEffect[] = [];
  for (const file of targets) {
    const group = effectGroup(file.path)!;
    let hunks: PatchHunk[] = [];
    if (group === 'style' || group === 'markup' || group === 'docs') {
      const patch = await readFilePatch(repositoryPath, before, landed, file.path);
      if (patch.state === 'available') hunks = patch.hunks;
    }
    const dependents = dependentLines(findings, file.path);
    const input: EffectInput = {
      file,
      before: texts.before.get(file.path),
      after: texts.after.get(file.path),
      hunks,
      dependents,
      changedPaths,
      owner: await ownerOf(file.path),
      revision: { before, landed },
      ...(group === 'assets'
        ? { sizes: { before: file.status === 'A' ? undefined : await sizeAt(repositoryPath, before, file.path), after: file.status === 'D' ? undefined : await sizeAt(repositoryPath, landed, file.path) } }
        : {}),
      ...(group === 'manifest'
        ? {
            lockfiles: lockfiles
              .filter((lockfile) => generatedFrom(lockfile.path, changedPaths) === file.path)
              .map((lockfile) => ({ path: lockfile.path, before: texts.before.get(lockfile.path), after: texts.after.get(lockfile.path) })),
          }
        : {}),
    };
    if (group === 'style' && file.status !== 'D') {
      const classes = classNamesOf(changedSelectors(input.before, input.after, hunks)).slice(0, 8);
      const importers = dependents.flatMap((line) => (line.path ? [line.path] : []));
      input.classUsers = await classUsers(repositoryPath, landed, context.graph, context.repository, file.path, classes, importers);
    }
    const effect = describeFileEffect(input);
    if (effect) effects.push(effect);
  }
  return groupEffects(effects);
}
