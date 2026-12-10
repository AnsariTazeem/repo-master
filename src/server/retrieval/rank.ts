import { baselineOrder, maxCandidates } from './baseline.ts';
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

export type RankOptions = Pick<RerankOptions, 'fetch' | 'sleep' | 'timeoutMs' | 'maxRetries' | 'model' | 'baseUrl' | 'usage'>;

export interface RankedItems<T> {
  items: T[];
  ranker: RankerReport;
}

export interface RankConfig<T> {
  ranker?: RankerChoice;
  /** Text the baseline and the reranker read for one item. */
  describe: (item: T) => string;
  /**
   * First stage that orders the items before any reranking, such as the scoped signals.
   * Without it the keyword baseline orders them.
   */
  order?: (items: T[]) => T[];
  rerank?: RankOptions;
}

/**
 * Orders evidence for a question. The first stage (keyword baseline or the given order) always runs.
 * When the SIE reranker is requested, or chosen by `auto` because a key is set, it reorders the first
 * `maxCandidates` items; any failure keeps the first-stage order and reports why.
 */
export async function rank<T extends { id: string }>(items: T[], question: string, config: RankConfig<T>): Promise<RankedItems<T>> {
  const requested = config.ranker ?? 'auto';
  const { describe } = config;
  let ordered: T[];
  if (config.order) ordered = config.order(items);
  else {
    const byId = new Map(items.map((item) => [item.id, item]));
    ordered = baselineOrder(items.map((item) => ({ id: item.id, text: describe(item) })), question).map((id) => byId.get(id)!);
  }
  const useSie = requested === 'sie' || (requested === 'auto' && sieKey() !== undefined);
  if (!useSie) return { items: ordered, ranker: { requested, used: 'baseline', status: 'ok' } };
  const head = ordered.slice(0, maxCandidates);
  if (!head.length) return { items: ordered, ranker: { requested, used: 'sie', status: 'ok' } };

  const result = await rerankWithSie({ ...config.rerank, question, candidates: head.map((item) => ({ id: item.id, text: describe(item) })) });
  if (result.status === 'ok') {
    const byId = new Map(head.map((item) => [item.id, item]));
    return {
      items: [...result.ids.map((id) => byId.get(id)!), ...ordered.slice(maxCandidates)],
      ranker: { requested, used: 'sie', status: 'ok', model: result.model, latencyMs: result.latencyMs },
    };
  }
  return { items: ordered, ranker: { requested, used: 'baseline', status: 'unavailable', reason: result.reason } };
}
