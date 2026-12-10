import { type EmbedSettings, embedItems, queryHash } from './client.ts';
import type { EmbeddingStore } from './store.ts';
import type { EmbeddingProgress, EmbeddingUnit, Vector } from './types.ts';

/** Most units each of the dense and sparse lists returns. */
export const semanticCandidates = 50;

export interface SemanticQuery {
  repository: string;
  /** Revisions the answer may cite; units of any other revision are never read. */
  commits: string[];
  question: string;
  /** Limits the units to one file. */
  path?: string;
}

export type SemanticOutcome =
  | { status: 'ok'; model: string; dense: EmbeddingUnit[]; sparse: EmbeddingUnit[] }
  | { status: 'unavailable'; reason: string };

export interface SemanticSearch {
  /** Nearest units by dense similarity and best matches by sparse weights, each best first. */
  search(query: SemanticQuery): Promise<SemanticOutcome>;
  progress(repository: string, commit: string): EmbeddingProgress | undefined;
}

const dot = (left: Float32Array, right: Float32Array) => {
  let sum = 0;
  for (let index = 0; index < left.length; index += 1) sum += left[index] * right[index];
  return sum;
};

const sparseDot = (query: Map<number, number>, vector: Vector['sparse']) => {
  let sum = 0;
  vector.indices.forEach((index, at) => {
    const weight = query.get(index);
    if (weight !== undefined) sum += weight * vector.values[at];
  });
  return sum;
};

const position = (unit: EmbeddingUnit) => `${unit.commit}\0${unit.path}\0${String(unit.startLine).padStart(9, '0')}\0${String(unit.endLine).padStart(9, '0')}`;

function best(units: Array<{ unit: EmbeddingUnit; score: number }>): EmbeddingUnit[] {
  return units
    .filter(({ score }) => score > 0)
    .sort((a, b) => b.score - a.score || (position(a.unit) < position(b.unit) ? -1 : 1))
    .slice(0, semanticCandidates)
    .map(({ unit }) => unit);
}

/** Searches the stored vectors of revisions whose embedding finished; the question's own vector is cached by its hash. */
export function createSemanticSearch(store: EmbeddingStore, settings: EmbedSettings): SemanticSearch {
  return {
    progress: (repository, commit) => store.progress(repository, commit, settings.model),

    async search({ repository, commits, question, path }) {
      const ready = [...new Set(commits)].filter((commit) => store.progress(repository, commit, settings.model)?.status === 'done');
      if (!ready.length) return { status: 'unavailable', reason: 'Embeddings are not ready for this revision' };
      const units = store.loadUnits(repository, ready, settings.model, path);
      if (!units.length) return { status: 'unavailable', reason: 'No embedded code matches this scope' };

      const hash = queryHash(question);
      const embedded = await embedItems(store, 'query', [{ hash, text: question }], { ...settings, batchSize: 1 });
      const query = embedded.vectors.get(hash);
      if (embedded.status !== 'ok' || !query) {
        return { status: 'unavailable', reason: embedded.status === 'ok' ? 'The question could not be embedded' : embedded.reason };
      }
      const weights = new Map(query.sparse.indices.map((index, at) => [index, query.sparse.values[at]]));
      return {
        status: 'ok',
        model: settings.model,
        dense: best(units.map(({ vector, ...unit }) => ({ unit, score: dot(query.dense, vector.dense) }))),
        sparse: best(units.map(({ vector, ...unit }) => ({ unit, score: sparseDot(weights, vector.sparse) }))),
      };
    },
  };
}
