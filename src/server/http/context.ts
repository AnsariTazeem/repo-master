import type { ImportService, QueueHooks } from '../jobs/index.ts';
import type { GraphStore } from '../indexing/index.ts';
import type { SemanticSearch } from '../embeddings/index.ts';
import type { DailyBudget, SieUsageStore } from '../sie/index.ts';
import type { SummaryService } from '../summary/index.ts';
import type { RankOptions } from '../retrieval/index.ts';
import type { ChatServices, createChatLogs } from '../chat/index.ts';
import type { CatalogSource, GithubClient, MergeRecord, RepositoryRecord, RepositorySummaryRecord, RepositoryMergeSelection } from '../repositories/index.ts';
import type { VisitorCollections } from '../visitors/index.ts';
import type { WorkspaceBudget } from '../packages/index.ts';
import type { FastifyRequest } from 'fastify';
import type { ViewService } from '../views/index.ts';
import type { RepositoryAccess } from './repository-access.ts';
import type { RouteMetrics } from './metrics.ts';
import type { createRateLimiter } from './rate-limit.ts';

/** What every route needs: the services behind it and the settings it was started with. */
export interface RouteContext {
  source: CatalogSource;
  gitRoot?: string;
  /** Most nodes the package map returns. */
  mapNodeCap?: number;
  /** Limits for reading one revision's package structure. */
  workspaceBudget?: WorkspaceBudget;
  imports?: ImportService;
  github?: Pick<GithubClient, 'status'>;
  graph?: GraphStore;
  backgroundIndexing?: boolean;
  patchLimit?: number;
  rerank?: RankOptions;
  /** Semantic search over embedded code; without it search stays lexical. */
  semantic?: SemanticSearch;
  /** Per-day record of hosted model calls; its credit total is part of the health report. */
  sieUsage?: Pick<SieUsageStore, 'creditsToday'> & Partial<Pick<SieUsageStore, 'usageToday'>>;
  /** Language model services for chat: usage log, daily token budget, result cache. */
  chat?: ChatServices;
  /** Writes the overview summary of a merge; without it only the computed overview is served. */
  summaries?: SummaryService;
  /** Site-wide daily generation budget that `/api/health` reports against. */
  sieBudget?: DailyBudget;
  /** Background job queue; without it opening or asking about a merge does not change the order of indexing. */
  queue?: QueueHooks;
  /** Computes and caches the combined view of a merge. */
  views: ViewService;
  /** Response times per route, reported with the health check. */
  metrics: RouteMetrics;
  limiter: ReturnType<typeof createRateLimiter>;
  chatLogs: ReturnType<typeof createChatLogs>;
  /** Per-visitor collections; without them every repository is visible to every request. */
  visitors?: VisitorCollections;
  /** Strict request-scoped access policy for public runtime. */
  access?: RepositoryAccess;
  /** Finds a repository by owner and name, only when it is in the requesting visitor's collection. */
  find: (request: FastifyRequest, owner: string, name: string) => RepositoryRecord | undefined;
  /** Exact comparison lookup; no need for a full repository history. */
  findMerge:(request:FastifyRequest,owner:string,name:string,number:number)=>RepositoryMergeSelection|undefined;
  /** Answer for a merge whose background indexing has not finished: its progress, or why it failed. */
  awaitingIndex: (repository: RepositorySummaryRecord, merge: MergeRecord) => object | undefined;
}

export interface RepositoryParams {
  owner: string;
  name: string;
}

export type MergeParams = RepositoryParams & { number: string };
