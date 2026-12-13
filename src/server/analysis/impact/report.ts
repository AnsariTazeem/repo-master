import { posix } from 'node:path';
import { localGitPath, prepareMergeBlobs, readFilePatch, skipDetail } from '../../merges/index.ts';
import { type ChangedPath, inspectLandedChanges } from '../../git/index.ts';
import { type GraphEdge, type GraphNode, type GraphStore, type SnapshotKey, type SnapshotRecord, type SourceSpan, adapterConfigured, fileNodeId, indexRevision, isReferenceTarget, isSourcePath } from '../../indexing/index.ts';
import { type MergeRecord, type RepositoryRecord, repositoryId } from '../../repositories/index.ts';
import { collectFileEffects } from './collect-effects.ts';
import type { EffectSection } from './file-effects.ts';
import { mapHunksToSymbols, type HunkRef } from './changed-symbols.ts';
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
  kind: 'out-of-scope' | 'unresolved-reference';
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

const compare = (left: string, right: string) => (left < right ? -1 : left > right ? 1 : 0);

const gapKinds = {
  'unresolved-module': 'unresolved-reference',
  'unresolved-export': 'unresolved-reference',
  'dynamic-import': 'unresolved-reference',
  'out-of-scope': 'out-of-scope',
} as const;

export async function buildImpactReport(
  repository: RepositoryRecord,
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
    if (path && !known.paths.includes(path)) known.paths.push(path);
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
      if (finding) findings.push(finding);
      continue;
    }
    if (!snapshots || !options.graph) {
      findings.push(unavailableFinding(file, indexedLanguage(file.path), 'No graph index is available, so this change stays file-level.'));
      continue;
    }
    const graph = options.graph;
    const sideKey = (side: 'after' | 'before') => (side === 'after' ? afterKey : beforeKey);
    const nodesAt = (key: SnapshotKey) => graph.readNodes(key, { path: file.path, limit: 1000 });
    const after = file.status === 'D' ? [] : nodesAt(afterKey);
    const before = file.status === 'A' ? [] : nodesAt(beforeKey);
    if (!after.length && !before.length) {
      addLimit('scope', { kind: 'out-of-scope', detail: 'Changed files outside the indexed scope stay file-level.' }, file.path);
      findings.push(unavailableFinding(file, indexedLanguage(file.path), 'This file is outside the indexed scope, so it stays file-level.'));
      continue;
    }

    const patch = await readFilePatch(repositoryPath, merge.before, merge.landed, file.path);
    const hunks = patch.state === 'available' ? patch.hunks : [];
    const mapped = mapHunksToSymbols(hunks, { after, before });
    const seeds: Array<{ node: GraphNode; side: 'after' | 'before'; scope: 'symbol' | 'file'; hunks: HunkRef[] }> = mapped.symbols.map((entry) => ({
      node: entry.node, side: entry.side, scope: 'symbol', hunks: entry.hunks,
    }));
    if (patch.state !== 'available' || mapped.unassigned.length || !seeds.length) {
      const side = file.status === 'D' ? 'before' : 'after';
      const node = (side === 'after' ? after : before).find((candidate) => candidate.kind === 'file');
      if (node) seeds.push({ node, side, scope: 'file', hunks: mapped.unassigned });
    }

    for (const seed of seeds) {
      const budgets = budgetsFor(seed.node.id);
      const key = sideKey(seed.side);
      const nodeRef = ref(seed.node);
      const { dependents, hidden } = reach(graph, key, seed.node.id, budgets);
      findings.push({
        id: `finding:${seed.node.id}`,
        changed: { ...nodeRef, effect: 'direct', scope: seed.scope, status: file.status, side: seed.side, hunks: seed.hunks },
        traversal: 'indexed',
        depth: budgets.depth,
        budgets,
        dependents,
        hidden,
      });
    }

    const gapSide = file.status === 'D' ? beforeKey : afterKey;
    for (const gap of graph.readGaps(gapSide, { path: file.path, limit: 1000 })) {
      const kind = gapKinds[gap.kind as keyof typeof gapKinds];
      if (!kind) continue;
      addLimit(
        kind,
        {
          kind,
          detail:
            kind === 'out-of-scope'
              ? 'Changed files reference modules outside the indexed scope.'
              : 'Changed files contain references that could not be resolved to a source symbol.',
        },
        file.path,
      );
    }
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

  if (snapshots && snapshots.after.coverage.omittedFiles > 0) {
    addLimit('omitted', { kind: 'out-of-scope', detail: 'Nearby files left out by the index budget cannot appear as dependents.' }, '', snapshots.after.coverage.omittedFiles);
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
    coverage: { limits: [...limits.values()].sort((left, right) => compare(left.kind + left.detail, right.kind + right.detail)) },
    effects,
  };
}

function nameOf(graph: GraphStore, key: SnapshotKey, id: string): ImpactNodeRef {
  const node = graph.readNode(key, id);
  return node ? ref(node) : { id, name: id, kind: 'file', path: '', language: '' };
}
