import type { GraphStore } from '../graph/graph-store.ts';
import { repositoryId, type MergeRecord, type RepositoryRecord } from '../merges/catalog.ts';
import { buildEvidencePool, type EvidenceItem, type PoolNote } from './evidence.ts';
import { rankScopedEvidence, rankerName } from './scoped-rank.ts';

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
      ranker: string;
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
  options: { gitRoot?: string; graph?: GraphStore },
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
  const ranked = rankScopedEvidence(items, question, { repository: id, commits, merge: merge?.number }, { limit });
  if (ranked.capped) notes.push({ kind: 'truncated', detail: 'More excerpts matched than the candidate cap allows; lower-scoring matches were not considered.' });
  if (!ranked.matched) notes.push({ kind: 'out-of-scope', detail: 'No excerpt in the pinned revisions matched this question.' });

  return {
    ...base,
    state: 'available',
    ranker: rankerName,
    evidence: ranked.results.map(({ rank, score, item, signals }) => ({ ...item, rank, score, signals })),
    coverage: { merges, poolSize: ranked.scoped, matched: ranked.matched, notes },
  };
}
