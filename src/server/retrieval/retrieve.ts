import type { GraphStore } from '../graph/graph-store.ts';
import { repositoryId, type MergeRecord, type RepositoryRecord } from '../merges/catalog.ts';
import { buildEvidencePool, buildRevisionPool, type EvidenceItem, type PoolNote } from './evidence.ts';
import { maxCandidates } from './baseline.ts';
import { rank, type RankerChoice, type RankerReport, type RankOptions } from './rank.ts';
import { rankScopedEvidence, rankerName, type RankScope } from './scoped-rank.ts';

export const retrievalLimits = { defaultLimit: 10, maxLimit: 50, maxQuestionLength: 1000 };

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
      /** Label of the baseline ordering. */
      baseline: string;
      state: 'available';
      evidence: RetrievedEvidence[];
      coverage: { merges: number[]; poolSize: number; matched: number; notes: PoolNote[] };
    }
  | { repository: string; revision?: string; merge?: number; question: string; limit: number; state: 'unavailable'; reason: string };

const usable = (merge: MergeRecord) => !merge.status || merge.status === 'ready' || merge.status === 'partial';

/**
 * Retrieves ranked evidence for a question about one merge, or about every ready merge of the repository
 * when no merge is named. Only excerpts from the pinned revisions of the selected merges are considered.
 */
export async function retrieveEvidence(
  repository: RepositoryRecord,
  merge: MergeRecord | undefined,
  question: string,
  limit: number,
  options: { gitRoot?: string; graph?: GraphStore; ranker?: RankerChoice; rerank?: RankOptions },
): Promise<RetrievalResult> {
  const id = repositoryId(repository);
  const base = { repository: id, ...(merge ? { merge: merge.number } : {}), question, limit };
  const selected = merge ? [merge] : repository.merges.filter(usable);
  const unavailable = (reason: string): RetrievalResult => ({ ...base, state: 'unavailable', reason });

  if (merge && !usable(merge)) return unavailable(merge.reason ?? 'This merged PR has not finished importing.');
  if (!selected.length) return unavailable('This repository has no merged PRs ready for retrieval.');

  const items: EvidenceItem[] = [];
  const notes: PoolNote[] = [];
  const merges: number[] = [];
  const failures: string[] = [];
  for (const candidate of [...selected].sort((left, right) => left.number - right.number)) {
    const pool = await buildEvidencePool(repository, candidate, options);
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
  return rankPool(base, items, notes, merges, { repository: id, commits, merge: merge?.number }, options);
}

type RetrievalBase = { repository: string; revision?: string; merge?: number; question: string; limit: number };

/** The single ranking stage: scoped signals order the pool, then the requested reranker reorders its head. */
async function rankPool(
  base: RetrievalBase,
  items: EvidenceItem[],
  notes: PoolNote[],
  merges: number[],
  scope: RankScope,
  options: { ranker?: RankerChoice; rerank?: RankOptions },
): Promise<RetrievalResult> {
  const { question, limit } = base;
  const ranked = rankScopedEvidence(items, question, scope, { limit: Math.max(limit, maxCandidates) });
  if (ranked.capped) notes.push({ kind: 'truncated', detail: 'More excerpts matched than the candidate cap allows; lower-scoring matches were not considered.' });
  if (!ranked.matched) notes.push({ kind: 'out-of-scope', detail: 'No excerpt in the pinned revisions matched this question.' });

  // The reranker orders the same capped head of the scored results that the chat route ranks.
  const scored = new Map(ranked.results.map((entry) => [entry.item.id, entry]));
  const reranked = await rank(
    ranked.results.map(({ item }) => item),
    question,
    {
      ranker: options.ranker,
      describe: (item) => `${item.path}\n${item.symbols.join(' ')}\n${item.text}`,
      order: (ordered) => ordered,
      rerank: options.rerank,
    },
  );
  const results = reranked.items.map((item) => scored.get(item.id)!);

  return {
    ...base,
    state: 'available',
    ranker: reranked.ranker,
    baseline: rankerName,
    evidence: results.slice(0, limit).map(({ score, item, signals }, index) => ({ ...item, rank: index + 1, score, signals })),
    coverage: { merges, poolSize: ranked.scoped, matched: ranked.matched, notes },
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
  },
): Promise<RetrievalResult> {
  const { repository, revision, question, limit } = options;
  const base = { repository, revision, question, limit };
  const pool = await buildRevisionPool(options);
  if (pool.state === 'unavailable') return { ...base, state: 'unavailable', reason: pool.reason };
  return rankPool(base, pool.items, [], [], { repository, commits: [revision] }, options);
}
