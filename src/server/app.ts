import fastify, { type FastifyRequest } from 'fastify';
import { registerRepositoryAccess, type RepositoryAccessOptions } from './http/repository-access.ts';
import { type CatalogSource, type GithubClient, type MergeRecord, type RepositoryRecord, type RepositorySummaryRecord, type RepositoryMemberScope, findRepository, isIndexing, useRepository } from './repositories/index.ts';
import type { ImportService } from './jobs/index.ts';
import { indexingState, unavailableMerge, type PageQuery } from './merges/index.ts';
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
import { type RateLimitSettings, applySecurity, createRateLimiter, maxBodyBytes, applyTiming, createRouteMetrics, registerErrorHandler, registerClientPages, registerRoutes, registerVisitors, registerProcessDiagnostics } from './http/index.ts';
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
  /** GitHub client for in-process rate-limit diagnostics. */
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
  /** Per-day record of hosted model calls used by in-process diagnostics. */
  sieUsage?: Pick<SieUsageStore, 'creditsToday'> & Partial<Pick<SieUsageStore, 'usageToday'>>;
  /** Language model services for chat: usage log, daily token budget, result cache, and transport overrides for tests. */
  chat?: ChatServices;
  /** Writes the overview summary of a merge; without it only the computed overview is served. */
  summaries?: SummaryService;
  /** Site-wide daily generation budget for in-process diagnostics. */
  sieBudget?: DailyBudget;
  /** Background job queue hooks for priority, embedding and in-process diagnostics. */
  queue?: QueueHooks;
  /** Per-client request limits for a public deployment; without them requests are not limited. */
  limits?: RateLimitSettings;
  /** Gives each visitor a private collection of repositories; without it every request sees every repository. */
  visitors?: VisitorCollections;
  /** Required by the production app; test fixtures can opt into the grant policy. */
  repositoryAccess?: RepositoryAccessOptions;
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
  repositoryAccess,
}: AppOptions = {}) {
  const app = fastify({ bodyLimit: maxBodyBytes });
  applySecurity(app, originSecret);
  registerErrorHandler(app);
  const metrics = createRouteMetrics();
  applyTiming(app, metrics);
  if (visitors) registerVisitors(app);
  if (repositoryAccess && !visitors) throw new Error('Repository access requires collections.');
  const access = repositoryAccess ? registerRepositoryAccess(app, repositoryAccess) : undefined;
  const source: CatalogSource = store ?? { repositories: () => catalog };
  const touchScoped = (request: FastifyRequest, record: Pick<RepositoryRecord, 'owner' | 'name' | 'artifactKey'>,
    member: RepositoryMemberScope['member']): boolean => {
    if (!access || !request.visitorId || record.artifactKey !== member.artifactKey || !access.matchesArtifact(request, record)) return false;
    // A read snapshot is not a renewed grant. Recheck immediately before
    // recency; the store separately fences the original member at its write.
    access.assert(request);
    source.touchRepository?.(member.owner, member.name, Date.now(), member.artifactKey, { visitorId: request.visitorId, member });
    return true;
  };

  /** Answer for a merge whose background indexing has not finished: its progress, or why it failed. */
  const awaitingIndex = (repository: RepositorySummaryRecord, merge: MergeRecord) => {
    if (!backgroundIndexing) return undefined;
    // A metadata-only cutover deliberately leaves old physical snapshots inert.
    // A verified request touching stale inventory queues only this comparison;
    // never report old completed progress as a current graph.
    if (merge.index &&
      ['inventory-ready', 'indexed', 'partial'].includes(merge.index.status) &&
      queue?.reindexStale(repository.owner, repository.name, merge.number)) {
      return indexingState(repository, { ...merge, index: { status: 'inventory-ready' } });
    }
    if (isIndexing(merge)) {
      queue?.prioritize(repository.owner, repository.name, merge.number);
      return indexingState(repository, merge);
    }
    if (merge.index?.status === 'failed') return unavailableMerge(repository, { ...merge, reason: merge.index.reason });
    return undefined;
  };

  const views = createViewService({ gitRoot, graph, patchLimit, cache: viewCache ?? createMemoryViewCache(), summaries, awaitingIndex });

  registerProcessDiagnostics(app,{github,sieUsage,sieBudget,chat,queue,metrics,views});

  registerRoutes(app, {
    source,
    gitRoot,
    mapNodeCap,
    workspaceBudget,
    imports,
    graph,
    backgroundIndexing,
    patchLimit,
    rerank,
    semantic,
    chat,
    summaries,
    queue,
    limiter: createRateLimiter(limits),
    chatLogs: createChatLogs(),
    visitors,
    access,
    views,
    find: (request, owner, name) => {
      const scoped = access?.capture(request, owner, name);
      const canonicalOwner = scoped?.member.owner ?? owner, canonicalName = scoped?.member.name ?? name;
      if (!access && visitors && !(request.visitorId && visitors.members(request.visitorId).has(`${owner}/${name}`))) return undefined;
      const record = access ? findRepository(source, canonicalOwner, canonicalName) : useRepository(source, canonicalOwner, canonicalName);
      if (access && record && (!scoped || !touchScoped(request, record, scoped.member))) return undefined;
      return record;
    },
    findMerge: (request,owner,name,number) => {
      const scoped=access?.capture(request,owner,name);
      const canonicalOwner=scoped?.member.owner??owner,canonicalName=scoped?.member.name??name;
      if(!access&&visitors&&!(request.visitorId&&visitors.members(request.visitorId).has(owner+'/'+name)))return undefined;
      if(scoped&&request.visitorId&&source.memberMerge){
        const selected=source.memberMerge({visitorId:request.visitorId,member:scoped.member},number);
        if(selected&&!touchScoped(request,selected.repository,scoped.member))return undefined;
        return selected;
      }
      // Existing in-memory and compatibility callers retain their legacy lookup.
      const repository=access?findRepository(source,canonicalOwner,canonicalName):useRepository(source,canonicalOwner,canonicalName);
      if(access&&repository&&(!scoped||!touchScoped(request,repository,scoped.member)))return undefined;
      const merge=repository?.merges.find(candidate=>candidate.number===number);
      return repository&&merge?{repository,merge}:undefined;
    },
    ...(access && source.memberRevision ? {findRevision: (request:FastifyRequest,owner:string,name:string,revision?:string) => {
      const scoped=access.capture(request,owner,name);
      if(!request.visitorId)return undefined;
      const selected=source.memberRevision?.({visitorId:request.visitorId,member:scoped.member},revision);
      if(selected&&!touchScoped(request,selected.repository,scoped.member))return undefined;
      return selected;
    }} : {}),
    ...(access && source.memberHistoryPage ? {findHistoryPage: (request:FastifyRequest,owner:string,name:string,query:PageQuery) => {
      const scoped=access.capture(request,owner,name);
      if(!request.visitorId)return undefined;
      const selected=source.memberHistoryPage?.({visitorId:request.visitorId,member:scoped.member},query);
      if(selected&&!touchScoped(request,selected.repository,scoped.member))return undefined;
      return selected;
    }} : {}),
    awaitingIndex,
  });

  if (clientRoot) registerClientPages(app, clientRoot);

  return app;
}
