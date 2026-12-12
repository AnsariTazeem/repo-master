import { type Config } from '../config/index.ts';
import type { GraphStore } from '../indexing/index.ts';
import type { SieUsageSink } from '../sie/index.ts';
import type { EmbedBudget, EmbedSettings } from './client.ts';
import { embedRevision } from './embed-revision.ts';
import { createSemanticSearch, type SemanticSearch } from './search.ts';
import type { EmbeddingStore } from './store.ts';

/** Embedding settings from the process settings; `usage` receives one entry per SIE call. */
export function embedSettings(config: Pick<Config, 'sie' | 'embeddings'>, usage?: SieUsageSink, budget?: EmbedBudget): EmbedSettings {
  return { model: config.sie.embedModel, batchSize: config.embeddings.batchSize, baseUrl: config.sie.baseUrl, usage, budget };
}

/** The daily token allowance shared by all visitors, counted in the store. */
export function dailyEmbedBudget(
  store: { embedTokensToday(now?: number): number; addEmbedTokens(tokens: number, now?: number): void },
  dailyTokens: number,
): EmbedBudget {
  return { remaining: () => dailyTokens - store.embedTokensToday(), spend: (tokens) => store.addEmbedTokens(tokens) };
}

/** What the server needs for semantic search: a way to embed a revision and a way to search the vectors. */
export function createSemanticService(options: { embeddings: EmbeddingStore; graph: GraphStore; settings: EmbedSettings; chunkCap: number }) {
  const { embeddings, graph, settings, chunkCap } = options;
  const search: SemanticSearch = createSemanticSearch(embeddings, settings);
  return {
    search,
    /**
     * Embeds one indexed revision; resolves to its progress, or undefined when it has no index. `observe` receives
     * every SIE call of this run, so the caller can report one summary instead of one line per call.
     */
    embed: (target: { repository: string; repositoryPath: string; commit: string }, observe?: SieUsageSink) =>
      embedRevision({
        store: embeddings,
        graph,
        settings: observe
          ? { ...settings, usage: { record: (entry) => (settings.usage?.record(entry), observe.record(entry)) } }
          : settings,
        chunkCap,
        ...target,
      }),
  };
}
