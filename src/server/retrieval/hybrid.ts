import type { EmbeddingUnit, SemanticSearch } from '../embeddings/index.ts';
import { sieKey } from '../sie/index.ts';
import type { RankerChoice } from './rank.ts';

/** Constant of reciprocal rank fusion: how fast the weight of a result falls with its position. */
export const fusionConstant = 60;

/** How a search was ordered, and why it fell back to the lexical order when it did. */
export interface SearchReport {
  mode: 'lexical' | 'hybrid';
  /** The embedding model whose vectors took part in a hybrid search. */
  model?: string;
  reason?: string;
}

/**
 * Fuses ranked lists of ids: each id scores the sum of `1 / (k + position)` over the lists that hold it.
 * Equal scores keep the order of the first list that ranks the id best, then the id itself, so the result
 * is the same on every run.
 */
export function reciprocalRankFusion(lists: string[][], k = fusionConstant): string[] {
  const scores = new Map<string, { score: number; best: number; list: number }>();
  lists.forEach((list, listIndex) => {
    const seen = new Set<string>();
    let position = 0;
    for (const id of list) {
      if (seen.has(id)) continue;
      seen.add(id);
      position += 1;
      const entry = scores.get(id) ?? { score: 0, best: position, list: listIndex };
      entry.score += 1 / (k + position);
      if (position < entry.best || (position === entry.best && listIndex < entry.list)) Object.assign(entry, { best: position, list: listIndex });
      scores.set(id, entry);
    }
  });
  return [...scores.entries()]
    .sort(([leftId, left], [rightId, right]) => right.score - left.score || left.best - right.best || left.list - right.list || (leftId < rightId ? -1 : leftId > rightId ? 1 : 0))
    .map(([id]) => id);
}

interface Span {
  id: string;
  commit: string;
  path: string;
  startLine: number;
  endLine: number;
}

/**
 * Maps ranked units to the items they cover, in rank order and without repeats. An item is covered when its
 * lines of the same file and revision lie at least half inside the unit.
 */
export function itemsCoveredBy(units: EmbeddingUnit[], items: Span[]): string[] {
  const ids: string[] = [];
  const seen = new Set<string>();
  for (const unit of units) {
    for (const item of items) {
      if (seen.has(item.id) || item.commit !== unit.commit || item.path !== unit.path) continue;
      const overlap = Math.min(item.endLine, unit.endLine) - Math.max(item.startLine, unit.startLine) + 1;
      if (overlap >= Math.ceil((item.endLine - item.startLine + 1) / 2)) {
        seen.add(item.id);
        ids.push(item.id);
      }
    }
  }
  return ids;
}

/**
 * The semantic search to use for one request: none when the baseline ranker was asked for or SIE has no key,
 * so those requests never call the hosted model.
 */
export function semanticFor(semantic: SemanticSearch | undefined, ranker: RankerChoice | undefined): SemanticSearch | undefined {
  return semantic && ranker !== 'baseline' && sieKey() !== undefined ? semantic : undefined;
}
