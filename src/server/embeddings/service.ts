import { type Config } from '../config/index.ts';
import type { GraphStore } from '../indexing/index.ts';
import type { SieUsageSink } from '../sie/index.ts';
import type { EmbedSettings } from './client.ts';
import { embedRevision } from './embed-revision.ts';
import { createSemanticSearch, type SemanticSearch } from './search.ts';
import type { EmbeddingStore } from './store.ts';

/** Embedding settings from the process settings; `usage` receives one entry per SIE call. */
export function embedSettings(config: Pick<Config, 'sie' | 'embeddings'>, usage?: SieUsageSink): EmbedSettings {
  return { model: config.sie.embedModel, batchSize: config.embeddings.batchSize, baseUrl: config.sie.baseUrl, usage };
}

/** What the server needs for semantic search: a way to embed a revision and a way to search the vectors. */
export function createSemanticService(options: { embeddings: EmbeddingStore; graph: GraphStore; settings: EmbedSettings; chunkCap: number }) {
  const { embeddings, graph, settings, chunkCap } = options;
  const search: SemanticSearch = createSemanticSearch(embeddings, settings);
  return {
    search,
    /** Embeds one indexed revision; resolves to its progress, or undefined when it has no index. */
    embed: (target: { repository: string; repositoryPath: string; commit: string }) =>
      embedRevision({ store: embeddings, graph, settings, chunkCap, ...target }),
  };
}
