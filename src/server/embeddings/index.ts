// Public entry of the embeddings module.
export { chunkFile, chunkLimits, contentHash, symbolUnit, unitText } from './chunks.ts';
export { budgetUsedUp, embedItems, estimateTokens, parseVector, queryHash } from './client.ts';
export type { EmbedBudget, EmbedSettings } from './client.ts';
export { embedRevision } from './embed-revision.ts';
export { createEmbeddingStore, embeddingMigration } from './store.ts';
export type { EmbeddingStore, StoredUnit } from './store.ts';
export type { EmbeddingProgress, EmbeddingUnit, UnitKind, Vector } from './types.ts';
export { createSemanticSearch, semanticCandidates } from './search.ts';
export type { SemanticOutcome, SemanticQuery, SemanticSearch } from './search.ts';
export { createSemanticService, dailyEmbedBudget, embedSettings } from './service.ts';
