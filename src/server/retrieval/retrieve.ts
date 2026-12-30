import type { GraphStore } from '../indexing/index.ts';
import { assertRequiredRepositoryFence, currentRepositoryFence, repositoryDataKey } from '../access/index.ts';
import { type MergeRecord, type RepositoryRecord, repositoryId } from '../repositories/index.ts';
import { defaultUnavailableReason, isUsable } from '../merges/index.ts';
import { prepareEvidencePool, repositoryPreflight, buildRevisionPool, type EvidenceItem, type PoolNote } from './evidence.ts';
import { maxCandidates } from './baseline.ts';
import { rank, type RankerChoice, type RankerReport, type RankOptions } from './rank.ts';
import { type SemanticSearch } from '../embeddings/index.ts';
import { itemsCoveredBy, reciprocalRankFusion, semanticFor, type SearchReport } from './hybrid.ts';
import { defaultCandidateCap, rankScopedEvidence, rankerName, type RankedEvidence, type RankScope } from './scoped-rank.ts';

export const retrievalLimits = { defaultLimit: 10, maxLimit: 50, maxQuestionLength: 1000 };
const maxRepositoryMerges = 16;

export interface RetrievedEvidence extends Omit<EvidenceItem, 'kind'> {
  rank: number;
  score: number;
  kind: EvidenceItem['kind'];
  signals: { exact: number; bm25: number; graph: number };
}

export type RetrievalResult =
  | {
      repository: string;
      revision?: string;
      merge?: number;
      question: string;
      limit: number;
      /** Which ranker was asked for, which one ordered the evidence, and why the baseline stood in if it did. */
      ranker: RankerReport;
      /** Whether semantic matches took part in the ordering, and why not when they did not. */
      search: SearchReport;
      /** Label of the baseline ordering. */
      baseline: string;
      state: 'available';
      evidence: RetrievedEvidence[];
      coverage: { merges: number[]; poolSize: number; matched: number; notes: PoolNote[] };
    }
  | { repository: string; revision?: string; merge?: number; question: string; limit: number; state: 'unavailable'; reason: string };

/**
 * Retrieves ranked evidence for a question about one merge, or about every ready merge of the repository
 * when no merge is named. Only excerpts from the pinned revisions of the selected merges are considered.
 */
export async function retrieveEvidence(
  repository: RepositoryRecord,
  merge: MergeRecord | undefined,
  question: string,
  limit: number,
  options: { gitRoot?: string; graph?: GraphStore; ranker?: RankerChoice; rerank?: RankOptions; semantic?: SemanticSearch; onAdmitted?: () => void },
): Promise<RetrievalResult> {
  const { owner, name, artifactKey, defaultBranch } = repository;
  const id = repositoryId({ owner, name });
  const fence = currentRepositoryFence();
  const dataKey = fence && repositoryDataKey({ owner, name, artifactKey });
  const check = () => {
    assertRequiredRepositoryFence();
    const replaced = repository.owner !== owner || repository.name !== name || repository.artifactKey !== artifactKey;
    if (replaced || currentRepositoryFence() !== fence || (fence && (fence.repository !== id || fence.dataKey !== dataKey))) {
      throw new Error('Repository operation crossed its original identity.');
    }
  };
  check();
  const pin = ({ number, url, before, landed, status, reason, basis }: MergeRecord) =>
    Object.freeze({ number, url, before, landed, status, reason, basis });
  const target = merge && pin(merge);
  const base = { repository: id, ...(target ? { merge: target.number } : {}), question, limit };
  const unavailable = (reason: string): RetrievalResult => ({ ...base, state: 'unavailable', reason });

  const selected: MergeRecord[] = [];
  if (target) {
    check();
    options.onAdmitted?.();
    check();
    if (!isUsable(target)) return unavailable(target.reason ?? defaultUnavailableReason);
    selected.push(target);
  } else {
    for (const candidate of repository.merges) {
      if (!isUsable(candidate)) continue;
      if (selected.length === maxRepositoryMerges) {
        return unavailable(`Repository retrieval supports at most ${maxRepositoryMerges} usable PRs. Specify a PR number in merge.`);
      }
      selected.push(pin(candidate));
    }
  }

  Object.freeze(selected);
  const snapshot = Object.freeze({ owner, name, artifactKey, defaultBranch, merges: selected });
  const budget = target ? undefined : repositoryPreflight();
  const poolOptions = { gitRoot: options.gitRoot, get graph() { return options.graph; } };
  const plans = [];
  for (const candidate of [...selected].sort((left, right) => left.number - right.number)) {
    check();
    const plan = await prepareEvidencePool(snapshot, candidate, poolOptions, budget);
    check();
    if (budget?.expired()) return unavailable(budget.failure);
    if ('denied' in plan) return unavailable(plan.denied);
    plans.push({ candidate, plan });
  }
  if (!target) {
    check();
    options.onAdmitted?.();
    check();
  }
  if (!selected.length) return unavailable('This repository has no merged PRs ready for retrieval.');

  const items: EvidenceItem[] = [];
  const notes: PoolNote[] = [];
  const merges: number[] = [];
  const failures: string[] = [];
  for (const { candidate, plan } of plans) {
    check();
    const pool = 'unavailable' in plan ? plan : await plan.collect();
    check();
    if ('unavailable' in pool) {
      failures.push(pool.unavailable);
      continue;
    }
    merges.push(candidate.number);
    items.push(...pool.items);
    const prefix = selected.length > 1 ? `#${candidate.number}: ` : '';
    notes.push(...pool.notes.map((note) => ({ ...note, detail: `${prefix}${note.detail}` })));
  }
  if (!merges.length) return unavailable(failures[0]);
  for (const failure of failures) notes.push({ kind: 'out-of-scope', detail: failure });

  const commits = selected.filter((candidate) => merges.includes(candidate.number)).flatMap((candidate) => [candidate.before, candidate.landed]);
  check();
  return rankPool(base, items, notes, merges, { repository: id, commits, merge: target?.number }, options, undefined, check);
}

type RetrievalBase = { repository: string; revision?: string; merge?: number; question: string; limit: number };

/** The single ranking stage: scoped signals order the pool, then the requested reranker reorders its head. */
async function rankPool(
  base: RetrievalBase,
  items: EvidenceItem[],
  notes: PoolNote[],
  merges: number[],
  scope: RankScope,
  options: { ranker?: RankerChoice; rerank?: RankOptions; semantic?: SemanticSearch },
  inherited?: SearchReport,
  check?: () => void,
): Promise<RetrievalResult> {
  const { question, limit } = base;
  const semantic = semanticFor(options.semantic, options.ranker);
  const outcome = semantic ? await semantic.search({ repository: scope.repository, commits: scope.commits, question }) : undefined;
  check?.();
  const hybrid = outcome?.status === 'ok';
  // Fusion needs every lexical match, not only the head that is shown.
  const ranked = rankScopedEvidence(items, question, scope, { limit: hybrid ? defaultCandidateCap : Math.max(limit, maxCandidates) });
  if (ranked.capped) notes.push({ kind: 'truncated', detail: 'More excerpts matched than the candidate cap allows; lower-scoring matches were not considered.' });

  // The reranker orders the same capped head of the scored results that the chat route ranks.
  let candidates: RankedEvidence[] = ranked.results;
  let search: SearchReport = inherited ?? { mode: 'lexical', ...(outcome?.status === 'unavailable' ? { reason: outcome.reason } : {}) };
  if (outcome?.status === 'ok') {
    const byId = new Map(ranked.scopedItems.map((item) => [item.id, item]));
    const lexical = new Map(ranked.results.map((entry) => [entry.item.id, entry]));
    const spans = ranked.scopedItems;
    const fused = reciprocalRankFusion([ranked.results.map(({ item }) => item.id), itemsCoveredBy(outcome.dense, spans), itemsCoveredBy(outcome.sparse, spans)]);
    candidates = fused.map(
      (id): RankedEvidence => lexical.get(id) ?? { rank: 0, score: 0, item: byId.get(id)!, signals: { exact: 0, bm25: 0, graph: 0 } },
    );
    search = { mode: 'hybrid', model: outcome.model };
  } else if (inherited?.mode === 'hybrid') {
    // The pool is already in fused order; matches without a lexical score keep their place in it.
    const lexical = new Map(ranked.results.map((entry) => [entry.item.id, entry]));
    const inScope = new Set(ranked.scopedItems.map((item) => item.id));
    candidates = items
      .filter((item) => inScope.has(item.id))
      .map((item): RankedEvidence => lexical.get(item.id) ?? { rank: 0, score: 0, item, signals: { exact: 0, bm25: 0, graph: 0 } });
  }
  if (!candidates.length && !ranked.matched) notes.push({ kind: 'out-of-scope', detail: 'No excerpt in the pinned revisions matched this question.' });
  const scored = new Map(candidates.map((entry) => [entry.item.id, entry]));
  check?.();
  const reranked = await rank(
    candidates.map(({ item }) => item),
    question,
    {
      ranker: options.ranker,
      describe: (item) => `${item.path}\n${item.symbols.join(' ')}\n${item.text}`,
      order: (ordered) => ordered,
      rerank: options.rerank,
    },
  );
  check?.();
  const results = reranked.items.map((item) => scored.get(item.id)!);

  return {
    ...base,
    state: 'available',
    ranker: reranked.ranker,
    search,
    baseline: rankerName,
    evidence: results.slice(0, limit).map(({ score, item, signals }, index) => ({ ...item, rank: index + 1, score, signals })),
    coverage: { merges, poolSize: ranked.scoped, matched: search.mode === 'hybrid' ? candidates.length : ranked.matched, notes },
  };
}

/** Retrieves ranked evidence for a question about the symbols of one pinned revision, through the same ranking as a merge. */
export async function retrieveRevisionEvidence(
  options: {
    graph?: GraphStore;
    repository: string;
    repositoryPath?: string;
    revision: string;
    question: string;
    limit: number;
    ranker?: RankerChoice;
    rerank?: RankOptions;
    semantic?: SemanticSearch;
  },
): Promise<RetrievalResult> {
  const { repository, revision, question, limit } = options;
  const base = { repository, revision, question, limit };
  // The pool already holds the semantic matches, so ranking it does not search again.
  const pool = await buildRevisionPool({ ...options, semantic: semanticFor(options.semantic, options.ranker) });
  if (pool.state === 'unavailable') return { ...base, state: 'unavailable', reason: pool.reason };
  return rankPool(base, pool.items, [], [], { repository, commits: [revision] }, { ranker: options.ranker, rerank: options.rerank }, pool.search);
}
