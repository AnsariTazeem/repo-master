import fastifyStatic from '@fastify/static';
import fastify from 'fastify';
import { type CatalogSource, type GithubClient, type MergeRecord, type RepositoryRecord, isIndexing, useRepository } from './repositories/index.ts';
import type { ImportService } from './jobs/index.ts';
import { indexingState, unavailableMerge } from './merges/index.ts';
import type { GraphStore } from './indexing/index.ts';
import { createChatLogs, type ChatServices } from './chat/index.ts';
import type { WorkspaceBudget } from './packages/index.ts';
import type { VisitorCollections } from './visitors/index.ts';
import type { SemanticSearch } from './embeddings/index.ts';
import type { DailyBudget, SieUsageStore } from './sie/index.ts';
import type { SummaryService } from './summary/index.ts';
import type { RankOptions } from './retrieval/index.ts';
import type { QueueHooks } from './jobs/index.ts';
import { type ViewCache, createMemoryViewCache, createViewService } from './views/index.ts';
import { type RateLimitSettings, applySecurity, createRateLimiter, maxBodyBytes, applyTiming, createRouteMetrics, registerErrorHandler, registerRoutes, registerVisitors } from './http/index.ts';
export interface AppOptions {
  clientRoot?: string;
  originSecret?: string;
  /** Directory holding read-only local Git data; missing data is reported as unavailable. */
  gitRoot?: string;
  /** Most nodes the package map returns. */
  mapNodeCap?: number;
  /** Limits for reading one revision's package structure. */
  workspaceBudget?: WorkspaceBudget;
  /** In-memory repositories, mainly for tests. Ignored when `store` is given. */
  catalog?: RepositoryRecord[];
  /** Persistent source of repositories and merges. */
  store?: CatalogSource;
  /** Accepts repository imports; without it importing is disabled. */
  imports?: ImportService;
  /** GitHub client whose token and rate limit status `/api/health` reports. */
  github?: Pick<GithubClient, 'status'>;
  /** Revision-pinned graph snapshots used for impact analysis; without it changes stay file-level. */
  graph?: GraphStore;
  /** Merges that a background worker indexes answer `indexing` instead of indexing inside the request. */
  backgroundIndexing?: boolean;
  /** Largest patch, in bytes, returned for one file. */
  patchLimit?: number;
  /** Settings for the hosted reranker, mainly a replacement `fetch` for tests. */
  rerank?: RankOptions;
  /** Semantic search over embedded code; without it search stays lexical. */
  semantic?: SemanticSearch;
  /** Per-day record of hosted model calls; its credit total is part of the health report. */
  sieUsage?: Pick<SieUsageStore, 'creditsToday'> & Partial<Pick<SieUsageStore, 'usageToday'>>;
  /** Language model services for chat: usage log, daily token budget, result cache, and transport overrides for tests. */
  chat?: ChatServices;
  /** Writes the overview summary of a merge; without it only the computed overview is served. */
  summaries?: SummaryService;
  /** Site-wide daily generation budget that `/api/health` reports against. */
  sieBudget?: DailyBudget;
  /** Background job queue hooks: priority for merges in use, embedding on use, and the health report. */
  queue?: QueueHooks;
  /** Per-client request limits for a public deployment; without them requests are not limited. */
  limits?: RateLimitSettings;
  /** Gives each visitor a private collection of repositories; without it every request sees every repository. */
  visitors?: VisitorCollections;
  /** Stores computed merge views; without it they are kept in memory for this process only. */
  viewCache?: ViewCache;
}

export function createApp({
  clientRoot,
  originSecret,
  gitRoot,
  mapNodeCap,
  workspaceBudget,
  catalog = [],
  store,
  imports,
  github,
  graph,
  backgroundIndexing,
  patchLimit,
  rerank,
  semantic,
  sieUsage,
  chat,
  summaries,
  sieBudget,
  queue,
  limits,
  visitors,
  viewCache,
}: AppOptions = {}) {
  const app = fastify({ bodyLimit: maxBodyBytes });
  applySecurity(app, originSecret);
  registerErrorHandler(app);
  const metrics = createRouteMetrics();
  applyTiming(app, metrics);
  if (visitors) registerVisitors(app);
  const source: CatalogSource = store ?? { repositories: () => catalog };

  /** Answer for a merge whose background indexing has not finished: its progress, or why it failed. */
  const awaitingIndex = (repository: RepositoryRecord, merge: MergeRecord) => {
    if (!backgroundIndexing) return undefined;
    if (isIndexing(merge)) {
      queue?.prioritize(repository.owner, repository.name, merge.number);
      return indexingState(repository, merge);
    }
    if (merge.index?.status === 'failed') return unavailableMerge(repository, { ...merge, reason: merge.index.reason });
    if ((merge.index?.status === 'indexed' || merge.index?.status === 'partial') &&
      queue?.reindexStale(repository.owner, repository.name, merge.number)) {
      return indexingState(repository, merge);
    }
    return undefined;
  };

  const views = createViewService({ gitRoot, graph, patchLimit, cache: viewCache ?? createMemoryViewCache(), summaries, awaitingIndex });

  registerRoutes(app, {
    source,
    gitRoot,
    mapNodeCap,
    workspaceBudget,
    imports,
    github,
    graph,
    backgroundIndexing,
    patchLimit,
    rerank,
    semantic,
    sieUsage,
    chat,
    summaries,
    sieBudget,
    queue,
    limiter: createRateLimiter(limits),
    chatLogs: createChatLogs(),
    visitors,
    views,
    metrics,
    find: (request, owner, name) => {
      if (visitors && !(request.visitorId && visitors.members(request.visitorId).has(`${owner}/${name}`))) return undefined;
      return useRepository(source, owner, name);
    },
    awaitingIndex,
  });

  if (clientRoot) app.register(fastifyStatic, { root: clientRoot });

  return app;
}
