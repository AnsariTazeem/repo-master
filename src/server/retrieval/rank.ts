import { baselineOrder, maxCandidates, type Candidate } from './baseline.ts';
import { rerankWithSie, sieKey, type RerankOptions } from './sie.ts';

export type RankerChoice = 'baseline' | 'sie' | 'auto';

export const isRankerChoice = (value: unknown): value is RankerChoice =>
  value === 'baseline' || value === 'sie' || value === 'auto';

export interface RankerReport {
  requested: RankerChoice;
  /** The ranker that produced the order. */
  used: 'baseline' | 'sie';
  /** `unavailable` means the requested ranker failed and the baseline order was returned. */
  status: 'ok' | 'unavailable';
  reason?: string;
  model?: string;
  latencyMs?: number;
}

export interface RankedEvidence {
  ids: string[];
  ranker: RankerReport;
}

export type RankOptions = Pick<RerankOptions, 'fetch' | 'sleep' | 'timeoutMs' | 'maxRetries' | 'model' | 'baseUrl'>;

/** Orders at most `maxCandidates` candidates; the baseline order is always the fallback. */
export async function rankEvidence(
  question: string,
  candidates: Candidate[],
  requested: RankerChoice = 'auto',
  options: RankOptions = {},
): Promise<RankedEvidence> {
  const pool = candidates.slice(0, maxCandidates);
  const baseline = baselineOrder(pool, question);
  const byId = new Map(pool.map((candidate) => [candidate.id, candidate]));
  const ordered = baseline.map((id) => byId.get(id)!);
  const useSie = requested === 'sie' || (requested === 'auto' && sieKey() !== undefined);
  if (!useSie) return { ids: baseline, ranker: { requested, used: 'baseline', status: 'ok' } };
  if (!ordered.length) return { ids: [], ranker: { requested, used: 'sie', status: 'ok' } };

  const result = await rerankWithSie({ ...options, question, candidates: ordered });
  if (result.status === 'ok') {
    return { ids: result.ids, ranker: { requested, used: 'sie', status: 'ok', model: result.model, latencyMs: result.latencyMs } };
  }
  return { ids: baseline, ranker: { requested, used: 'baseline', status: 'unavailable', reason: result.reason } };
}
