import type { GraphStore } from '../graph/graph-store.ts';
import { repositoryId, type MergeRecord, type RepositoryRecord } from '../merges/catalog.ts';
import { buildEvidencePool, type EvidenceItem, type PoolNote } from './evidence.ts';
import { maxCandidates } from './baseline.ts';
import { rankEvidence, type RankerChoice, type RankerReport, type RankOptions } from './rank.ts';
import { rankScopedEvidence, rankerName } from './scoped-rank.ts';
import { sieKey } from './sie.ts';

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
  | { repository: string; merge?: number; question: string; limit: number; state: 'unavailable'; reason: string };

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
  const requested = options.ranker ?? 'auto';
  const ranked = rankScopedEvidence(items, question, { repository: id, commits, merge: merge?.number }, { limit: Math.max(limit, maxCandidates) });
  if (ranked.capped) notes.push({ kind: 'truncated', detail: 'More excerpts matched than the candidate cap allows; lower-scoring matches were not considered.' });
  if (!ranked.matched) notes.push({ kind: 'out-of-scope', detail: 'No excerpt in the pinned revisions matched this question.' });

  // The reranker orders the same capped head of the baseline results that the chat route ranks.
  let results = ranked.results;
  let ranker: RankerReport = { requested, used: 'baseline', status: 'ok' };
  if (requested === 'sie' || (requested === 'auto' && sieKey() !== undefined)) {
    const head = results.slice(0, maxCandidates);
    const candidates = head.map(({ item }) => ({ id: item.id, text: `${item.path}\n${item.symbols.join(' ')}\n${item.text}` }));
    const reranked = await rankEvidence(question, candidates, 'sie', options.rerank);
    ranker = { ...reranked.ranker, requested };
    if (reranked.ranker.used === 'sie') {
      const byId = new Map(head.map((entry) => [entry.item.id, entry]));
      results = [...reranked.ids.map((evidenceId) => byId.get(evidenceId)!), ...results.slice(maxCandidates)];
    }
  }

  return {
    ...base,
    state: 'available',
    ranker,
    baseline: rankerName,
    evidence: results.slice(0, limit).map(({ score, item, signals }, index) => ({ ...item, rank: index + 1, score, signals })),
    coverage: { merges, poolSize: ranked.scoped, matched: ranked.matched, notes },
  };
}
