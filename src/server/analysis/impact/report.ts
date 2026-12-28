import { posix } from 'node:path';
import { localGitPath, prepareMergeBlobs, readFilePatch, skipDetail } from '../../merges/index.ts';
import { type ChangedPath, inspectLandedChanges } from '../../git/index.ts';
import { type GraphEdge, type GraphNode, type GraphStore, type SnapshotKey, type SnapshotRecord, type SourceSpan, adapterConfigured, fileKind, fileNodeId, indexRevision, isReferenceTarget, isSourcePath, searchDepth } from '../../indexing/index.ts';
import { type MergeRecord, type RepositoryComparisonInput, repositoryId } from '../../repositories/index.ts';
import { collectFileEffects } from './collect-effects.ts';
import type { EffectSection } from './file-effects.ts';
import { mapHunksToSymbols, type ChangedLines, type HunkRef } from './changed-symbols.ts';
import {
  impactDefaults,
  normalizeBudgets,
  snapshotImpactGraph,
  traverseDependents,
  type HiddenCounts,
  type TraversalBudgets,
} from './traverse.ts';

export interface ImpactNodeRef {
  id: string;
  name: string;
  kind: GraphNode['kind'];
  path: string;
  /** `typescript` for TypeScript and JavaScript, the language id for other indexed languages, otherwise the file extension. */
  language: string;
}

export interface ImpactStep {
  /** Relation from the depending code to the code it depends on. */
  kind: GraphEdge['kind'];
  basis: GraphEdge['basis'];
  from: ImpactNodeRef;
  to: ImpactNodeRef;
  /** Revision whose source holds the span. */
  revision: string;
  path: string;
  span: SourceSpan;
}

export interface ImpactDependent {
  node: ImpactNodeRef;
  hops: number;
  /** A resolved source relationship proves a dependency, not a runtime outcome. */
  effect: 'possible';
  /** Shortest evidenced path from the dependent down to the changed endpoint. */
  path: ImpactStep[];
}

export interface ImpactFinding {
  id: string;
  /** Changed endpoint. Its code changed in this merge. */
  changed: ImpactNodeRef & {
    effect: 'direct';
    scope: 'symbol' | 'file';
    status: ChangedPath['status'];
    /** Which revision the endpoint was found in. */
    side: 'after' | 'before';
    hunks: HunkRef[];
    /** First mapped change on each side, when a textual patch was available. */
    lines?: ChangedLines;
  };
  traversal: 'indexed' | 'unavailable';
  /** Why no dependents were searched, when traversal is unavailable. */
  reason?: string;
  depth: number;
  budgets: TraversalBudgets;
  dependents: ImpactDependent[];
  hidden: HiddenCounts & { reason: string[] };
}

export interface CoverageLimit {
  /** Each limit describes its own scope. Counts can overlap and must not be added across limits. */
  kind: 'out-of-scope' | 'unresolved-reference' | 'dependents-checked' | 'dependents-unchecked';
  detail: string;
  count: number;
  paths: string[];
}

export interface ImpactReport {
  repository: string;
  merge: number;
  comparison: { before: string; landed: string };
  state: 'available';
  depth: { default: number; max: number; requested: number; endpoint?: string };
  budgets: TraversalBudgets;
  summary: { changedFiles: number; endpoints: number; symbols: number; dependents: number };
  findings: ImpactFinding[];
  coverage: { limits: CoverageLimit[] };
  /** What each changed file without symbols affects, grouped by kind of file. */
  effects: EffectSection[];
}

export type ImpactResult = ImpactReport | { repository: string; merge: number; comparison: ImpactReport['comparison']; state: 'unavailable'; reason: string };

export interface ImpactOptions {
  gitRoot?: string;
  graph?: GraphStore;
  /** Reverse hops for every endpoint, or only for `endpoint` when one is named. */
  depth?: number;
  endpoint?: string;
  fanOut?: number;
  nodes?: number;
}

const languageNames: Record<string, string> = {
  go: 'Go', py: 'Python', rs: 'Rust', java: 'Java', kt: 'Kotlin', rb: 'Ruby', php: 'PHP', cs: 'C#',
  c: 'C', h: 'C', cc: 'C++', cpp: 'C++', js: 'JavaScript', jsx: 'JavaScript', mjs: 'JavaScript', cjs: 'JavaScript',
  md: 'Markdown', json: 'JSON', yml: 'YAML', yaml: 'YAML', toml: 'TOML', css: 'CSS', html: 'HTML', sh: 'Shell',
};

/** Display name for the language of a path that has no symbol index. */
export function languageOf(path: string) {
  const extension = posix.extname(path).slice(1).toLowerCase();
  return languageNames[extension] ?? (extension ? extension.toUpperCase() : 'Unrecognized files');
}

const ref = (node: GraphNode): ImpactNodeRef => ({ id: node.id, name: node.name, kind: node.kind, path: node.path, language: node.language });
const fileRef = (path: string, language: string): ImpactNodeRef => ({
  id: fileNodeId(path), name: posix.basename(path), kind: 'file', path, language,
});

/** Language id stored on indexed nodes of a path. */
const indexedLanguage = (path: string) => adapterConfigured(path)?.id ?? 'typescript';

/** Statements about the search for importers come first. */
const rank = (limit: CoverageLimit) => (limit.kind.startsWith('dependents') ? 0 : 1);

const compare = (left: string, right: string) => (left < right ? -1 : left > right ? 1 : 0);

const referenceLimits = {
  'unresolved-module': { kind: 'unresolved-reference', detail: 'A module referenced by the changed code could not be located in the revision.' },
  'unresolved-export': { kind: 'unresolved-reference', detail: 'A named export referenced by the changed code could not be resolved.' },
  'dynamic-import': { kind: 'unresolved-reference', detail: 'A dynamic import has a target that cannot be determined from the source.' },
  'external-module': { kind: 'out-of-scope', detail: 'An external package or aliased module was not resolved within the indexed source.' },
  'out-of-scope': { kind: 'out-of-scope', detail: 'A reference points outside the indexed part of this revision.' },
} as const;
const missingIndex = 'No graph index was available to trace dependencies for these changes.';
const fileLevelOnly = 'These file types are compared at file level; their dependents are not traced.';
const unsupportedCode = 'The dependency index does not support the language of these changed files.';

export async function buildImpactReport(
  repository: RepositoryComparisonInput,
  merge: MergeRecord,
  options: ImpactOptions,
): Promise<ImpactResult> {
  const comparison = { before: merge.before, landed: merge.landed };
  const base = { repository: repositoryId(repository), merge: merge.number, comparison };
  const unavailable = (reason: string): ImpactResult => ({ ...base, state: 'unavailable', reason });

  const repositoryPath = localGitPath(options.gitRoot, repository);
  if (!repositoryPath) return unavailable(`No local Git data is available for ${base.repository}.`);
  let files: ChangedPath[];
  try {
    files = (await inspectLandedChanges(repositoryPath, merge.before, merge.landed)).files;
  } catch {
    return unavailable('The pinned revisions could not be read from the local Git data.');
  }

  const requested = normalizeBudgets({ depth: options.depth, fanOut: options.fanOut, nodes: options.nodes });
  const defaults = normalizeBudgets({ fanOut: options.fanOut, nodes: options.nodes });
  const budgetsFor = (id: string): TraversalBudgets => (options.endpoint === undefined || options.endpoint === id ? requested : defaults);

  const blobs = await prepareMergeBlobs(repositoryPath, comparison).catch(() => undefined);
  const indexable = files.filter((file) => isSourcePath(file.path) || isReferenceTarget(file.path));
  const afterKey: SnapshotKey = { repository: base.repository, commit: merge.landed };
  const beforeKey: SnapshotKey = { repository: base.repository, commit: merge.before };
  let snapshots: { after: SnapshotRecord; before: SnapshotRecord } | undefined;
  if (indexable.length && options.graph) {
    try {
      const changedPaths = files.map((file) => file.path);
      const index = (commit: string) => indexRevision({ graph: options.graph!, repositoryPath, repository: base.repository, commit, changedPaths, blobs });
      snapshots = { after: (await index(merge.landed)).snapshot, before: (await index(merge.before)).snapshot };
    } catch {
      return unavailable('The pinned revisions could not be indexed from the local Git data.');
    }
  }

  const findings: ImpactFinding[] = [];
  const limits = new Map<string, CoverageLimit>();
  const addLimit = (key: string, limit: Omit<CoverageLimit, 'count' | 'paths'>, path: string, count = 1) => {
    const known = limits.get(key) ?? { ...limit, count: 0, paths: [] };
    known.count += count;
    if (path && known.paths.length < 100 && !known.paths.includes(path)) known.paths.push(path);
    limits.set(key, known);
  };

  const unavailableFinding = (file: ChangedPath, language: string, reason: string, hunks: HunkRef[] = []): ImpactFinding => ({
    id: `finding:${fileNodeId(file.path)}`,
    changed: { ...fileRef(file.path, language), effect: 'direct', scope: 'file', status: file.status, side: file.status === 'D' ? 'before' : 'after', hunks },
    traversal: 'unavailable',
    reason,
    depth: 0,
    budgets: defaults,
    dependents: [],
    hidden: { fanOut: 0, nodes: 0, depth: 0, reason: [] },
  });

  const reach = (graph: GraphStore, key: SnapshotKey, seed: string, budgets: TraversalBudgets) => {
    const result = traverseDependents(snapshotImpactGraph(graph, key), seed, budgets);
    const dependents: ImpactDependent[] = result.dependents.map((dependent) => ({
      node: ref(dependent.node),
      hops: dependent.hops,
      effect: 'possible',
      path: dependent.path.map((edge) => ({
        kind: edge.kind,
        basis: edge.basis,
        from: nameOf(graph, key, edge.source),
        to: nameOf(graph, key, edge.target),
        revision: key.commit,
        path: edge.path,
        span: edge.span,
      })),
    }));
    const reasons = [
      ...(result.hidden.depth ? [`${result.hidden.depth} more dependents lie beyond ${budgets.depth} hops`] : []),
      ...(result.hidden.fanOut ? [`${result.hidden.fanOut} edges were skipped by the ${budgets.fanOut}-edge fan-out budget`] : []),
      ...(result.hidden.nodes ? [`${result.hidden.nodes} dependents were left out by the ${budgets.nodes}-dependent budget`] : []),
    ];
    return { dependents, hidden: { ...result.hidden, reason: reasons } };
  };

  /** A changed stylesheet, page, asset or data file with the files that reference it. */
  const referencedFinding = (file: ChangedPath): ImpactFinding | undefined => {
    if (!snapshots || !options.graph || !isReferenceTarget(file.path)) return undefined;
    const side = file.status === 'D' ? 'before' : 'after';
    const key = side === 'after' ? afterKey : beforeKey;
    const node = options.graph.readNode(key, fileNodeId(file.path));
    if (!node) return undefined;
    const budgets = budgetsFor(node.id);
    return {
      id: `finding:${node.id}`,
      changed: { ...ref(node), effect: 'direct', scope: 'file', status: file.status, side, hunks: [] },
      traversal: 'indexed',
      depth: budgets.depth,
      budgets,
      ...reach(options.graph, key, node.id, budgets),
    };
  };

  for (const file of [...files].sort((left, right) => compare(left.path, right.path))) {
    if (!isSourcePath(file.path)) {
      const finding = referencedFinding(file);
      if (finding) {
        findings.push(finding);
      } else {
        const reason = isReferenceTarget(file.path)
          ? (snapshots ? 'These changed files were absent from the dependency index.' : missingIndex)
          : (fileKind(file.path) === 'code-other' ? unsupportedCode : fileLevelOnly);
        addLimit(reason, { kind: 'out-of-scope', detail: reason }, file.path);
      }
      continue;
    }
    if (!snapshots || !options.graph) {
      addLimit(missingIndex, { kind: 'out-of-scope', detail: missingIndex }, file.path);
      findings.push(unavailableFinding(file, indexedLanguage(file.path), 'No graph index is available, so this change stays file-level.'));
      continue;
    }
    const graph = options.graph;
    const sideKey = (side: 'after' | 'before') => (side === 'after' ? afterKey : beforeKey);
    const nodesAt = (key: SnapshotKey) => graph.readNodes(key, { path: file.path, limit: 1000 });
    const after = file.status === 'D' ? [] : nodesAt(afterKey);
    const before = file.status === 'A' ? [] : nodesAt(beforeKey);
    if (!after.length && !before.length) {
      addLimit('unread', { kind: 'out-of-scope', detail: 'Changed files that could not be read stay file-level.' }, file.path);
      findings.push(unavailableFinding(file, indexedLanguage(file.path), 'This file could not be read, so it stays file-level.'));
      continue;
    }

    const patch = await readFilePatch(repositoryPath, merge.before, merge.landed, file.path);
    const hunks = patch.state === 'available' ? patch.hunks : [];
    const mapped = mapHunksToSymbols(hunks, { after, before });
    const seeds: Array<{ node: GraphNode; side: 'after' | 'before'; scope: 'symbol' | 'file'; hunks: HunkRef[]; lines: ChangedLines }> = mapped.symbols.map((entry) => ({
      node: entry.node, side: entry.side, scope: 'symbol', hunks: entry.hunks, lines: entry.lines,
    }));
    if (patch.state !== 'available' || mapped.unassigned.length || !seeds.length) {
      const side = file.status === 'D' ? 'before' : 'after';
      const node = (side === 'after' ? after : before).find((candidate) => candidate.kind === 'file');
      if (node) seeds.push({ node, side, scope: 'file', hunks: mapped.unassigned, lines: mapped.unassignedLines });
    }

    for (const seed of seeds) {
      const budgets = budgetsFor(seed.node.id);
      const key = sideKey(seed.side);
      const nodeRef = ref(seed.node);
      const { dependents, hidden } = reach(graph, key, seed.node.id, budgets);
      findings.push({
        id: `finding:${seed.node.id}`,
        changed: { ...nodeRef, effect: 'direct', scope: seed.scope, status: file.status, side: seed.side, hunks: seed.hunks, lines: seed.lines },
        traversal: 'indexed',
        depth: budgets.depth,
        budgets,
        dependents,
        hidden,
      });
    }

    // A removed symbol in an otherwise surviving file is traced on the before revision.
    // One file can have repeated gaps on either side. Count it once per reason, not once per reference.
    const sides = new Set(seeds.map((seed) => seed.side));
    if (!sides.size) {
      const reason = 'No indexed endpoint was available on the changed side of these files.';
      addLimit(reason, { kind: 'out-of-scope', detail: reason }, file.path);
      sides.add(file.status === 'D' ? 'before' : 'after');
    }
    const fileLimits = new Map<string, Omit<CoverageLimit, 'paths' | 'count'>>();
    for (const side of sides) {
      for (const gap of graph.readGaps(sideKey(side), { path: file.path, limit: 1000 })) {
        if (gap.kind === 'unreadable-file') {
          const reason = gap.detail.replace(/^File was not read: /, '');
          fileLimits.set(`unread:${reason}`, { kind: 'out-of-scope', detail: `Symbol analysis was unavailable: ${reason}.` });
        } else if (Object.hasOwn(referenceLimits, gap.kind)) {
          fileLimits.set(gap.kind, referenceLimits[gap.kind as keyof typeof referenceLimits]);
        }
      }
    }
    for (const [key, limit] of fileLimits) addLimit(key, limit, file.path);
    if (patch.state !== 'available') {
      addLimit('patch', { kind: 'out-of-scope', detail: 'Some hunks could not be read, so those files stay file-level.' }, file.path);
    }
  }

  for (const reason of ['limit', 'unavailable'] as const) {
    const paths = [...new Set(blobs?.skipped.filter((item) => item.reason === reason).map((item) => item.path))].sort(compare);
    if (blobs && paths.length) {
      addLimit(`fetch:${reason}`, { kind: 'out-of-scope', detail: skipDetail(blobs, reason) }, '', paths.length);
      limits.get(`fetch:${reason}`)!.paths.push(...paths.slice(0, 100));
    }
  }

  if (snapshots && options.graph) {
    for (const limit of dependentLimits(options.graph, snapshots, afterKey, beforeKey, files)) limits.set(`${limit.kind}:${limit.detail}`, limit);
  }

  findings.sort((left, right) =>
    left.changed.scope === right.changed.scope
      ? compare(left.changed.path, right.changed.path) || compare(left.changed.id, right.changed.id)
      : left.changed.scope === 'symbol' ? -1 : 1,
  );
  const effects = await collectFileEffects({ repositoryPath, repository: base.repository, before: merge.before, landed: merge.landed, files, findings, graph: options.graph }).catch(
    () => [] as EffectSection[],
  );
  const dependentCount = new Set(findings.flatMap((finding) => finding.dependents.map((dependent) => dependent.node.id))).size;
  return {
    ...base,
    state: 'available',
    depth: {
      default: impactDefaults.depth,
      max: impactDefaults.maxDepth,
      requested: requested.depth,
      ...(options.endpoint === undefined ? {} : { endpoint: options.endpoint }),
    },
    budgets: requested,
    summary: {
      changedFiles: files.length,
      endpoints: findings.length,
      symbols: findings.filter((finding) => finding.changed.scope === 'symbol').length,
      dependents: dependentCount,
    },
    findings,
    coverage: { limits: [...limits.values()].sort((left, right) => rank(left) - rank(right) || compare(left.kind + left.detail, right.kind + right.detail)) },
    effects,
  };
}

/** Files that import the changed code, found on both sides of the merge, up to the deepest hop an impact view can ask for. */
function importersOf(graph: GraphStore, key: SnapshotKey, paths: string[]): Set<string> {
  const found = new Set<string>();
  const seen = new Set(paths);
  let frontier = paths;
  for (let hop = 0; hop < searchDepth && frontier.length; hop += 1) {
    frontier = graph.readImporters(key, frontier).filter((path) => !seen.has(path));
    for (const path of frontier) {
      seen.add(path);
      found.add(path);
    }
  }
  return found;
}

const firstPaths = 5;

/** The plain statements about the search for importers: how many were checked, and what could not be. */
function dependentLimits(
  graph: GraphStore,
  snapshots: { after: SnapshotRecord; before: SnapshotRecord },
  afterKey: SnapshotKey,
  beforeKey: SnapshotKey,
  files: ChangedPath[],
): Array<CoverageLimit & { kind: 'dependents-checked' | 'dependents-unchecked' }> {
  const changed = (side: ChangedPath['status'][]) => files.filter((file) => !side.includes(file.status) && (isSourcePath(file.path) || isReferenceTarget(file.path))).map((file) => file.path);
  const importers = new Set([...importersOf(graph, afterKey, changed(['D'])), ...importersOf(graph, beforeKey, changed(['A']))]);
  const gaps = [afterKey, beforeKey].flatMap((key) => graph.readGaps(key, { kind: 'budget', limit: 1000 })).filter((gap) => gap.path && gap.detail.startsWith('Not checked because '));
  const uncheckedPaths = [...new Set(gaps.map((gap) => gap.path))].filter((path) => !importers.has(path)).sort(compare);
  const unchecked = Math.max(snapshots.after.coverage.search?.unchecked ?? 0, snapshots.before.coverage.search?.unchecked ?? 0, uncheckedPaths.length);
  const notDownloaded = Math.max(snapshots.after.coverage.search?.notDownloaded ?? 0, snapshots.before.coverage.search?.notDownloaded ?? 0);
  const oversized = Math.max(snapshots.after.coverage.search?.oversized ?? 0, snapshots.before.coverage.search?.oversized ?? 0);
  const out: Array<CoverageLimit & { kind: 'dependents-checked' | 'dependents-unchecked' }> = [
    { kind: 'dependents-checked', detail: `Checked ${importers.size} ${importers.size === 1 ? 'file' : 'files'} that import the changed code`, count: importers.size, paths: [] },
  ];
  if (unchecked > 0) {
    const reasons = [...new Set(gaps.map((gap) => gap.detail.slice('Not checked because '.length)))].slice(0, 3);
    const detail = `At least ${unchecked} ${unchecked === 1 ? 'candidate file' : 'candidate files'} could not be checked${reasons.length ? ': ' + reasons.join('; ') : ''}`;
    out.push({ kind: 'dependents-unchecked', detail: `${detail}.${uncheckedPaths.length ? ' First: ' + uncheckedPaths.slice(0, firstPaths).join(', ') : ''}`, count: unchecked, paths: uncheckedPaths.slice(0, firstPaths) });
  }
  if (notDownloaded > 0) {
    out.push({
      kind: 'dependents-unchecked',
      detail: `At least ${notDownloaded} source ${notDownloaded === 1 ? 'file is' : 'files are'} not downloaded yet, so ${notDownloaded === 1 ? 'it was' : 'they were'} not searched for importers`,
      count: notDownloaded,
      paths: [],
    });
  }
  if (oversized > 0) {
    out.push({ kind: 'dependents-unchecked', detail: `At least ${oversized} source ${oversized === 1 ? 'file exceeded' : 'files exceeded'} the fallback search size limit`, count: oversized, paths: [] });
  }
  return out;
}

function nameOf(graph: GraphStore, key: SnapshotKey, id: string): ImpactNodeRef {
  const node = graph.readNode(key, id);
  return node ? ref(node) : { id, name: id, kind: 'file', path: '', language: '' };
}
