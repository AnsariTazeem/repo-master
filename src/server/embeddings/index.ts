// Public entry of the embeddings module.
export { chunkFile, chunkLimits, contentHash, symbolUnit, unitText } from './chunks.ts';
export { embedItems, parseVector, queryHash } from './client.ts';
export type { EmbedSettings } from './client.ts';
export { embedRevision } from './embed-revision.ts';
export { createEmbeddingStore, embeddingMigration } from './store.ts';
export type { EmbeddingStore, StoredUnit } from './store.ts';
export type { EmbeddingProgress, EmbeddingUnit, UnitKind, Vector } from './types.ts';
