import { createHash } from 'node:crypto';
import { posix } from 'node:path';
import { assertRequiredRepositoryFence } from '../access/index.ts';
import { localGitPath, readFilePatch } from '../merges/index.ts';
import { type ChangedPath, commitPattern, inspectLandedChanges, readSourceRange, runGit } from '../git/index.ts';
import { type GraphNode, type GraphStore, type SnapshotKey, isSourcePath } from '../indexing/index.ts';
import { type MergeRecord, type RepositoryRecord, repositoryId } from '../repositories/index.ts';
import { buildImpactReport } from '../analysis/index.ts';
import type { EmbeddingUnit, SemanticSearch } from '../embeddings/index.ts';
import { baselineOrder, maxCandidates, terms } from './baseline.ts';
import { reciprocalRankFusion, type SearchReport } from './hybrid.ts';
import { findTestReferences } from './test-references.ts';

export type EvidenceKind = 'hunk' | 'symbol' | 'neighbor' | 'test';

/** A bounded source excerpt pinned to one revision of one repository. */
export interface EvidenceItem {
  /** Stable for the same merge, repository, revision, path and line range. */
  id: string;
  /** Why the excerpt was collected first; `roles` lists every reason. */
  kind: EvidenceKind;
  roles: EvidenceKind[];
  repository: string;
  /** The merge the excerpt was collected for; absent when it was collected from one revision alone. */
  merge?: number;
  commit: string;
  path: string;
  startLine: number;
  endLine: number;
  text: string;
  /** Name and graph kind of the indexed symbol, set on excerpts that were read from the graph. */
  name?: string;
  nodeKind?: GraphNode['kind'];
  /** Names of indexed symbols that the excerpt covers or is about. */
  symbols: string[];
  /** True for changed symbols and the dependents and use sites on their evidenced impact paths. */
  onImpactPath: boolean;
  /** Reverse hops from a changed symbol; 0 for the changed symbol itself. */
  hops?: number;
}

export interface PoolNote {
  kind: 'unavailable-index' | 'truncated' | 'out-of-scope' | 'unresolved-reference' | 'tests' | 'dependents';
  detail: string;
}

export interface EvidencePool {
  repository: string;
  merge: number;
  commits: { before: string; landed: string };
  items: EvidenceItem[];
  notes: PoolNote[];
}

export const poolLimits = {
  excerptLines: 40,
  symbolLines: 60,
  chunksPerHunk: 3,
  hunksPerFile: 20,
  files: 80,
  symbolsPerFile: 60,
  dependents: 200,
  testSymbols: 12,
  testFiles: 10,
  testExcerptsPerFile: 2,
  testContext: 6,
  useSiteContext: 3,
};

const testPath = /(^|\/)(__tests__|tests?|specs?)\/|\.(test|spec)\.[^/]+$|_test\.go$|(^|\/)test_[^/]+\.py$/;
export const isTestPath = (path: string) => testPath.test(path);

const priority: Record<EvidenceKind, number> = { hunk: 0, symbol: 1, neighbor: 2, test: 3 };

class Sources {
  private cache = new Map<string, string[] | undefined>();
  private repositoryPath: string;

  constructor(repositoryPath: string) {
    this.repositoryPath = repositoryPath;
  }

  async lines(commit: string, path: string): Promise<string[] | undefined> {
    const key = `${commit}:${path}`;
    if (!this.cache.has(key)) {
      let lines: string[] | undefined;
      try {
        const content = await runGit(this.repositoryPath, ['cat-file', 'blob', key], { maxBuffer: 2 * 1024 * 1024 });
        if (!content.includes(0)) {
          lines = new TextDecoder('utf-8').decode(content).split('\n');
          if (lines.at(-1) === '') lines.pop();
        }
      } catch {
        lines = undefined;
      }
      this.cache.set(key, lines);
    }
    return this.cache.get(key);
  }
}

class Collector {
  readonly byKey = new Map<string, EvidenceItem>();
  private repository: string;
  private merge: number;
  private sources: Sources;

  constructor(repository: string, merge: number, sources: Sources) {
    this.repository = repository;
    this.merge = merge;
    this.sources = sources;
  }

  /** Adds an excerpt clipped to `maxLines`; repeats of the same range merge their roles. */
  async add(
    kind: EvidenceKind,
    commit: string,
    path: string,
    start: number,
    end: number,
    extra: { symbols?: string[]; onImpactPath?: boolean; hops?: number; maxLines?: number } = {},
  ) {
    const lines = await this.sources.lines(commit, path);
    if (!lines?.length) return;
    const startLine = Math.max(1, start);
    const endLine = Math.min(lines.length, end, startLine + (extra.maxLines ?? poolLimits.excerptLines) - 1);
    if (startLine > endLine) return;

    const key = `${this.repository}|${commit}|${path}|${startLine}|${endLine}`;
    const known = this.byKey.get(key);
    if (known) {
      if (!known.roles.includes(kind)) known.roles.push(kind);
      for (const symbol of extra.symbols ?? []) if (!known.symbols.includes(symbol)) known.symbols.push(symbol);
      known.onImpactPath ||= extra.onImpactPath ?? false;
      if (extra.hops !== undefined) known.hops = Math.min(known.hops ?? extra.hops, extra.hops);
      return;
    }
    this.byKey.set(key, {
      id: `ev_${createHash('sha256').update(`${this.merge}|${key}`).digest('hex').slice(0, 16)}`,
      kind,
      roles: [kind],
      repository: this.repository,
      merge: this.merge,
      commit,
      path,
      startLine,
      endLine,
      text: lines.slice(startLine - 1, endLine).join('\n'),
      symbols: [...(extra.symbols ?? [])],
      onImpactPath: extra.onImpactPath ?? false,
      ...(extra.hops === undefined ? {} : { hops: extra.hops }),
    });
  }
}

const compare = (left: string, right: string) => (left < right ? -1 : left > right ? 1 : 0);

type PoolOptions = { gitRoot?: string; graph?: GraphStore; testSearchGit?: typeof runGit };
type PoolResult = EvidencePool | { unavailable: string };

const inventoryFailure = 'The repository change inventory could not be verified within the retrieval limits. Specify a PR number in merge.';
const unreadablePins = 'The pinned revisions could not be read from the local Git data.';
const inventoryLimits = { milliseconds: 5000, bytes: 64 * 1024, paths: 80 };
type InventoryResult = { files: ChangedPath[] } | { unavailable: string } | { denied: string };

/** Shared by repository-wide inventory reads only. Git bounds stderr separately per command. */
export function repositoryPreflight() {
  const deadline = performance.now() + inventoryLimits.milliseconds;
  const signal = AbortSignal.timeout(inventoryLimits.milliseconds);
  let remainingBytes = inventoryLimits.bytes;
  let remainingPaths = inventoryLimits.paths;
  const expired = () => signal.aborted || performance.now() >= deadline;

  async function read(path: string, args: string[], input?: string) {
    const timeout = Math.floor(deadline - performance.now());
    if (timeout < 1 || remainingBytes < 1) throw new Error(inventoryFailure);
    const output = await runGit(path, args, { input, signal, timeout, maxBuffer: remainingBytes });
    remainingBytes -= output.length;
    if (expired()) throw new Error(inventoryFailure);
    return output;
  }

  async function inventory(path: string, { before, landed }: MergeRecord): Promise<InventoryResult> {
    if (!commitPattern.test(before) || !commitPattern.test(landed)) return { unavailable: unreadablePins };
    try {
      const types = await read(path, ['cat-file', '--batch-check=%(objecttype)'], `${before}\n${landed}\n`);
      if (types.toString() !== 'commit\ncommit\n') return { unavailable: unreadablePins };
      // Match inspectLandedChanges framing, but stop decoding at the first excess record.
      const data = await read(path, [
        'diff', '--no-ext-diff', '--no-textconv', '--no-renames', '--ignore-submodules=none',
        '--name-status', '-z', before, landed, '--',
      ]);
      const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
      const files: ChangedPath[] = [];
      for (let offset = 0; offset < data.length;) {
        if (!remainingPaths) {
          return { denied: `Repository retrieval supports at most ${inventoryLimits.paths} changed paths across PRs. Specify a PR number in merge.` };
        }
        const status = String.fromCharCode(data[offset]);
        const end = data.indexOf(0, offset + 2);
        if ((status !== 'A' && status !== 'D' && status !== 'M' && status !== 'T') || data[offset + 1] !== 0 || end <= offset + 2) {
          return { denied: inventoryFailure };
        }
        files.push({ status, path: decoder.decode(data.subarray(offset + 2, end)) });
        remainingPaths--;
        offset = end + 1;
      }
      return { files };
    } catch {
      assertRequiredRepositoryFence();
      // A failed command may have exhausted its output allowance. Never start another one.
      return { denied: inventoryFailure };
    }
  }
  return { inventory, expired, failure: inventoryFailure };
}

/**
 * Collects the bounded excerpts that answers can cite for one merge: changed hunks, indexed symbols of
 * changed files, dependents of changed symbols with their use sites, and tests that mention changed symbols.
 * Every excerpt is read from the before or landed revision of the merge.
 */
export async function buildEvidencePool(
  repository: RepositoryRecord,
  merge: MergeRecord,
  options: PoolOptions,
): Promise<PoolResult> {
  const plan = await prepareEvidencePool(repository, merge, options);
  if ('denied' in plan) return { unavailable: plan.denied };
  return 'unavailable' in plan ? plan : plan.collect();
}

/** Read only the pinned path inventory so the whole request can be admitted before any impact or source work. */
export async function prepareEvidencePool(
  repository: RepositoryRecord,
  merge: MergeRecord,
  options: PoolOptions,
  budget?: ReturnType<typeof repositoryPreflight>,
): Promise<{ collect: () => Promise<PoolResult> } | { unavailable: string } | { denied: string }> {
  const id = repositoryId(repository);
  const repositoryPath = localGitPath(options.gitRoot, repository);
  if (!repositoryPath) return { unavailable: `No local Git data is available for ${id}.` };

  let files: ChangedPath[];
  if (budget) {
    const result = await budget.inventory(repositoryPath, merge);
    if (!('files' in result)) return result;
    files = result.files;
  } else {
    try {
      files = (await inspectLandedChanges(repositoryPath, merge.before, merge.landed)).files;
    } catch {
      assertRequiredRepositoryFence();
      return { unavailable: unreadablePins };
    }
  }
  return { collect: () => collectEvidence(repository, merge, options, repositoryPath, files) };
}

async function collectEvidence(
  repository: RepositoryRecord,
  merge: MergeRecord,
  options: PoolOptions,
  repositoryPath: string,
  files: ChangedPath[],
): Promise<PoolResult> {
  const id = repositoryId(repository);
  const report = await buildImpactReport(repository, merge, { gitRoot: options.gitRoot, graph: options.graph });
  if (report.state === 'unavailable') return { unavailable: report.reason };

  const sources = new Sources(repositoryPath);
  const collector = new Collector(id, merge.number, sources);
  const notes: PoolNote[] = [];
  const sorted = [...files].sort((left, right) => compare(left.path, right.path));

  if (sorted.length > poolLimits.files) {
    notes.push({ kind: 'truncated', detail: `Only the first ${poolLimits.files} of ${sorted.length} changed files contribute hunks.` });
  }
  for (const file of sorted.slice(0, poolLimits.files)) {
    const patch = await readFilePatch(repositoryPath, merge.before, merge.landed, file.path);
    if (patch.state !== 'available') continue;
    const kind: EvidenceKind = isTestPath(file.path) ? 'test' : 'hunk';
    for (const hunk of patch.hunks.slice(0, poolLimits.hunksPerFile)) {
      const landed = hunk.newLines > 0;
      const commit = landed ? merge.landed : merge.before;
      const start = landed ? hunk.newStart : hunk.oldStart;
      const length = landed ? hunk.newLines : hunk.oldLines;
      for (let chunk = 0; chunk < poolLimits.chunksPerHunk && chunk * poolLimits.excerptLines < length; chunk++) {
        const first = start + chunk * poolLimits.excerptLines;
        await collector.add(kind, commit, file.path, first, Math.min(first + poolLimits.excerptLines - 1, start + length - 1));
      }
    }
  }

  const graph = options.graph;
  if (graph) {
    const landedKey: SnapshotKey = { repository: id, commit: merge.landed };
    for (const file of sorted.filter((candidate) => candidate.status !== 'D' && isSourcePath(candidate.path))) {
      const nodes = graph
        .readNodes(landedKey, { path: file.path, limit: 1000 })
        .filter((node) => node.kind !== 'file' && node.span)
        .sort((left, right) => left.span!.startLine - right.span!.startLine || compare(left.id, right.id))
        .slice(0, poolLimits.symbolsPerFile);
      for (const node of nodes) {
        await collector.add('symbol', merge.landed, node.path, node.span!.startLine, node.span!.endLine, {
          symbols: [node.name],
          maxLines: poolLimits.symbolLines,
        });
      }
    }

    let dependents = 0;
    for (const finding of report.findings) {
      if (finding.traversal !== 'indexed') continue;
      const key: SnapshotKey = { repository: id, commit: finding.changed.side === 'after' ? merge.landed : merge.before };
      if (finding.changed.scope === 'symbol') {
        const node = graph.readNode(key, finding.changed.id);
        if (node?.span) {
          await collector.add('symbol', key.commit, node.path, node.span.startLine, node.span.endLine, {
            symbols: [node.name],
            onImpactPath: true,
            hops: 0,
            maxLines: poolLimits.symbolLines,
          });
        }
      }
      for (const dependent of finding.dependents) {
        if (dependents++ >= poolLimits.dependents) break;
        const node = graph.readNode(key, dependent.node.id);
        if (node?.span) {
          await collector.add('neighbor', key.commit, node.path, node.span.startLine, node.span.endLine, {
            symbols: [node.name],
            onImpactPath: true,
            hops: dependent.hops,
            maxLines: poolLimits.symbolLines,
          });
        }
        for (const step of dependent.path) {
          await collector.add(
            'neighbor',
            step.revision,
            step.path,
            step.span.startLine - poolLimits.useSiteContext,
            step.span.endLine + poolLimits.useSiteContext,
            { symbols: [step.from.name], onImpactPath: true, hops: dependent.hops },
          );
        }
      }
    }
    if (dependents > poolLimits.dependents) {
      notes.push({ kind: 'truncated', detail: `Only the first ${poolLimits.dependents} dependents of changed symbols are included.` });
    }

    const names = [
      ...new Set(report.findings.filter((finding) => finding.changed.scope === 'symbol').map((finding) => finding.changed.name)),
    ]
      .filter((name) => name.length >= 4)
      .sort()
      .slice(0, poolLimits.testSymbols);
    await collectTests(repositoryPath, merge.landed, names, sources, collector, notes, options.testSearchGit);
  } else {
    notes.push({ kind: 'unavailable-index', detail: 'No graph index is available, so symbols, neighbors and tests are not part of the evidence.' });
  }

  for (const limit of report.coverage.limits) {
    if (limit.kind === 'dependents-checked') notes.push({ kind: 'dependents', detail: limit.detail });
    else if (limit.kind === 'dependents-unchecked') notes.push({ kind: 'truncated', detail: limit.detail });
    else notes.push({ kind: limit.kind, detail: `${limit.detail} (${limit.count} ${limit.count === 1 ? 'item' : 'items'})` });
  }

  const items = [...collector.byKey.values()].sort(
    (left, right) =>
      priority[left.kind] - priority[right.kind] ||
      compare(left.path, right.path) ||
      left.startLine - right.startLine ||
      left.endLine - right.endLine ||
      compare(left.commit, right.commit),
  );
  return { repository: id, merge: merge.number, commits: { before: merge.before, landed: merge.landed }, items, notes };
}

async function collectTests(
  repositoryPath: string,
  commit: string,
  names: string[],
  sources: Sources,
  collector: Collector,
  notes: PoolNote[],
  git?: typeof runGit,
) {
  if (!names.length) return;
  const found = await findTestReferences(repositoryPath, commit, names, isTestPath, git);
  if (!found.ok) {
    notes.push({ kind: 'tests', detail: 'Tests that reference changed symbols could not be searched.' });
    return;
  }
  const matched = found.paths;
  if (matched.length > poolLimits.testFiles) {
    notes.push({ kind: 'truncated', detail: `Only the first ${poolLimits.testFiles} of ${matched.length} test files that mention changed symbols are included.` });
  }
  const word = new RegExp(`(?<![\\w$])(?:${names.map((name) => name.replace(/[$()*+.?[\\\]^{|}]/g, '\\$&')).join('|')})(?![\\w$])`);
  for (const path of matched.slice(0, poolLimits.testFiles)) {
    const lines = (await sources.lines(commit, path)) ?? [];
    let added = 0;
    let covered = 0;
    for (let index = 0; index < lines.length && added < poolLimits.testExcerptsPerFile; index++) {
      if (index < covered || !word.test(lines[index])) continue;
      const match = names.filter((name) => lines[index].includes(name));
      const start = index + 1 - poolLimits.testContext;
      const end = index + 1 + poolLimits.testContext;
      await collector.add('test', commit, path, start, end, { symbols: match });
      covered = end;
      added++;
    }
  }
}

const maxNodes = 5000;

export type RevisionPool =
  | { state: 'available'; items: EvidenceItem[]; search: SearchReport }
  | { state: 'unavailable'; reason: string };

/**
 * Builds the candidate pool for one question from the graph snapshot of a single revision, the one-revision case of the merge pool.
 * Symbols are shortlisted by name and path, then their source is read from that same revision.
 */
export async function buildRevisionPool(options: {
  graph?: GraphStore;
  repository: string;
  repositoryPath?: string;
  revision: string;
  question: string;
  /** Adds nearest and sparse matches of embedded code to the name matches. */
  semantic?: SemanticSearch;
  /** Limits the semantic matches to one file. */
  path?: string;
  /** Preserve matching file chunks even when they contain no named symbol. */
  includeFileChunks?: boolean;
}): Promise<RevisionPool> {
  const { graph, repository, repositoryPath, revision, question } = options;
  if (!commitPattern.test(revision)) return { state: 'unavailable', reason: 'The revision must be a full lowercase commit ID' };
  if (!graph || !graph.findSnapshot({ repository, commit: revision })) {
    return { state: 'unavailable', reason: 'This revision has not been indexed.' };
  }
  if (!repositoryPath) return { state: 'unavailable', reason: `No local Git data is available for ${repository}.` };

  const nodes = graph
    .readNodes({ repository, commit: revision }, { limit: maxNodes })
    .filter((node) => node.kind !== 'file' && node.span);
  const labels = nodes.map((node) => ({ id: node.id, text: `${node.name} ${node.path} ${terms(node.name).join(' ')}` }));
  const byId = new Map(nodes.map((node) => [node.id, {
    id: node.id, name: node.name, kind: node.kind, path: node.path, startLine: node.span!.startLine, endLine: node.span!.endLine,
  }]));

  let order = baselineOrder(labels, question);
  let search: SearchReport = { mode: 'lexical' };
  if (options.semantic) {
    const outcome = await options.semantic.search({ repository, commits: [revision], question, path: options.path });
    if (outcome.status === 'ok') {
      const candidatesOf = (units: EmbeddingUnit[]) => units.flatMap((unit) => {
        if (unit.kind !== 'chunk' || !options.includeFileChunks) return nodesOfUnit(unit, nodes);
        const id = `chunk:${unit.path}:${unit.startLine}:${unit.endLine}`;
        byId.set(id, { id, name: posix.basename(unit.path), kind: 'file', path: unit.path, startLine: unit.startLine, endLine: unit.endLine });
        return [id];
      });
      order = reciprocalRankFusion([order.slice(0, maxCandidates), candidatesOf(outcome.dense), candidatesOf(outcome.sparse)]);
      search = { mode: 'hybrid', model: outcome.model };
    } else search = { mode: 'lexical', reason: outcome.reason };
  }

  const items: EvidenceItem[] = [];
  for (const id of order) {
    if (items.length === maxCandidates) break;
    const node = byId.get(id);
    if (!node) continue;
    const startLine = node.startLine;
    const endLine = Math.min(node.endLine, startLine + poolLimits.excerptLines - 1);
    const source = await readSourceRange(repositoryPath, revision, node.path, startLine, endLine);
    if (source.state !== 'ok') continue;
    items.push({
      id: node.id,
      kind: 'symbol',
      roles: ['symbol'],
      repository,
      commit: revision,
      path: node.path,
      startLine,
      endLine,
      text: source.lines.map((line) => line.text).join('\n'),
      name: node.name,
      nodeKind: node.kind,
      symbols: [node.name],
      onImpactPath: false,
    });
  }
  return { state: 'available', items, search };
}

/** Graph nodes a unit stands for: the symbol itself, or the smallest symbols of the same file that its lines overlap. */
function nodesOfUnit(unit: EmbeddingUnit, nodes: GraphNode[]): string[] {
  if (unit.kind === 'symbol' && unit.nodeId) return [unit.nodeId];
  return nodes
    .filter((node) => node.path === unit.path && node.span!.startLine <= unit.endLine && node.span!.endLine >= unit.startLine)
    .sort((left, right) => left.span!.endLine - left.span!.startLine - (right.span!.endLine - right.span!.startLine) || compare(left.id, right.id))
    .slice(0, 2)
    .map((node) => node.id);
}
