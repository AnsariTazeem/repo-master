import fastifyStatic from '@fastify/static';
import fastify, { type FastifyReply } from 'fastify';
import {
  defaultCatalog,
  findMerge,
  isIndexing,
  type MergeRecord,
  useRepository,
  listRepositories,
  repositoryId,
  type CatalogSource,
  type RepositoryRecord,
} from './merges/catalog.ts';
import type { GithubClient } from './imports/github.ts';
import type { ImportService } from './imports/service.ts';
import { RequestError } from './imports/repository-url.ts';
import { readFilePatch } from './git/file-patch.ts';
import { readTreeLevel } from './git/tree.ts';
import { isTreePath, maxSourceLines, parseRange, readSourceRange } from './git/source-range.ts';
import { isPaged, pageMerges, PageError, type PageQuery } from './merges/page.ts';
import { readMergeInventory } from './merges/inventory.ts';
import { prepareMergeBlobs } from './merges/merge-blobs.ts';
import { isUsable, localGitPath, resolveMerge, unavailableMerge } from './merges/resolve.ts';
import { indexingState, indexStatusBody } from './merges/index-status.ts';
import type { GraphStore } from './graph/graph-store.ts';
import { buildImpactReport } from './impact/report.ts';
import { buildOverviewReport } from './overview/report.ts';
import { impactDefaults } from './impact/traverse.ts';
import { answerQuestion } from './chat/answer.ts';
import { createChatLogs } from './chat/log.ts';
import { isRankerChoice, type RankOptions } from './retrieval/rank.ts';
import { isMergeNumber, isQuestion, isRevision, parseRepositoryName, questionError, rankerError } from './retrieval/request.ts';
import { createRateLimiter, type RateLimitSettings } from './rate-limit.ts';
import { applySecurity, maxBodyBytes } from './security.ts';
import { retrievalLimits, retrieveEvidence, retrieveRevisionEvidence } from './retrieval/retrieve.ts';

export interface AppOptions {
  clientRoot?: string;
  /** Directory holding read-only local Git data; missing data is reported as unavailable. */
  gitRoot?: string;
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
  /** Per-client request limits for a public deployment; without them requests are not limited. */
  limits?: RateLimitSettings;
}

interface RepositoryParams {
  owner: string;
  name: string;
}

export function createApp({
  clientRoot,
  gitRoot,
  catalog = defaultCatalog,
  store,
  imports,
  github,
  graph,
  backgroundIndexing,
  patchLimit,
  rerank,
  limits,
}: AppOptions = {}) {
  const app = fastify({ bodyLimit: maxBodyBytes });
  applySecurity(app);
  const limiter = createRateLimiter(limits);
  const source: CatalogSource = store ?? { repositories: () => catalog };
  const chatLogs = createChatLogs();
  const lookup = ({ owner, name }: RepositoryParams) => useRepository(source, owner, name);
  const find = (owner: string, name: string) => useRepository(source, owner, name);

  /** Answer for a merge whose background indexing has not finished: its progress, or why it failed. */
  const awaitingIndex = (repository: RepositoryRecord, merge: MergeRecord) => {
    if (!backgroundIndexing) return undefined;
    if (isIndexing(merge)) return indexingState(repository, merge);
    if (merge.index?.status === 'failed') return unavailableMerge(repository, { ...merge, reason: merge.index.reason });
    return undefined;
  };

  app.get('/api/health', () => {
    const { authenticated, remaining, resetAt } = github?.status?.() ?? { authenticated: false, remaining: null, resetAt: null };
    return {
      status: 'ok',
      github: { authenticated, remaining, resetAt: resetAt === null ? null : new Date(resetAt * 1000).toISOString() },
    };
  });

  const summarize = (repository: RepositoryRecord) => ({
    id: repositoryId(repository),
    owner: repository.owner,
    name: repository.name,
    defaultBranch: repository.defaultBranch,
    status: !repository.status || repository.status === 'active' ? 'ready' : repository.status,
    ...(repository.failureReason ? { failureReason: repository.failureReason } : {}),
  });

  app.get('/api/repositories', () => ({ repositories: listRepositories(source).map(summarize) }));

  app.post<{ Body: { url?: unknown; branch?: unknown } | null }>('/api/repositories', { preHandler: limiter.guard('import') }, async (request, reply) => {
    if (!imports) return reply.code(501).send({ error: 'Importing repositories is not enabled.' });
    try {
      const body = request.body && typeof request.body === 'object' ? request.body : {};
      return reply.code(202).send({ repository: await imports.submit(body) });
    } catch (error) {
      if (error instanceof RequestError) return reply.code(error.status).send({ error: error.message });
      throw error;
    }
  });

  app.get<{ Params: RepositoryParams; Querystring: PageQuery }>('/api/repositories/:owner/:name/merges', (request, reply) => {
    const repository = lookup(request.params);
    if (!repository) return reply.code(404).send({ error: 'Unknown repository' });

    // Without paging parameters the whole list is returned, oldest number first.
    const paged = isPaged(request.query);
    let page;
    try {
      page = paged ? pageMerges(repository.merges, request.query) : { merges: repository.merges, nextCursor: null };
    } catch (error) {
      if (error instanceof PageError) return reply.code(400).send({ error: error.message });
      throw error;
    }
    return {
      repository: repositoryId(repository),
      defaultBranch: repository.defaultBranch,
      status: summarize(repository).status,
      merges: page.merges.map(({ number, url, before, landed, basis, mergedAt, title, author, status, reason, label, index }) => ({
        number,
        url,
        before,
        landed,
        ...(basis ? { basis } : {}),
        ...(paged && mergedAt ? { mergedAt } : {}),
        ...(paged && title ? { title } : {}),
        ...(paged && author ? { author } : {}),
        status: status ?? 'ready',
        ...(reason ? { reason } : {}),
        ...(label ? { label } : {}),
        ...(index ? { index } : {}),
      })),
      ...(paged ? { nextCursor: page.nextCursor, olderAvailable: repository.olderAvailable === true } : {}),
    };
  });

  app.post<{ Params: RepositoryParams }>('/api/repositories/:owner/:name/merges/older', { preHandler: limiter.guard('import') }, async (request, reply) => {
    if (!imports) return reply.code(501).send({ error: 'Importing repositories is not enabled' });
    try {
      return reply.code(202).send({ repository: imports.loadOlder(request.params.owner, request.params.name) });
    } catch (error) {
      if (error instanceof RequestError) return reply.code(error.status).send({ error: error.message });
      throw error;
    }
  });

  app.get<{ Params: RepositoryParams & { number: string } }>(
    '/api/repositories/:owner/:name/merges/:number/inventory',
    async (request, reply) => {
      const resolved = resolveMerge(find, request.params);
      if (resolved.state === 'not-found') return reply.code(404).send({ error: 'Unknown merged pull request' });

      if (resolved.state === 'unavailable') return resolved.body;
      const { repository, merge } = resolved;
      return readMergeInventory(gitRoot, repository, merge);
    },
  );

  app.get<{ Params: RepositoryParams & { number: string } }>(
    '/api/repositories/:owner/:name/merges/:number/status',
    async (request, reply) => {
      const resolved = resolveMerge(find, request.params);
      if (resolved.state === 'not-found') return reply.code(404).send({ error: 'Unknown merged pull request' });
      if (resolved.state === 'unavailable') {
        const { repository, merge } = resolved;
        if (merge.status === 'failed') {
          return { repository: repositoryId(repository), merge: merge.number, status: 'failed', reason: resolved.body.reason };
        }
        return reply.code(409).send({ error: resolved.body.reason });
      }
      return indexStatusBody(resolved.repository, resolved.merge);
    },
  );

  app.get<{ Params: RepositoryParams & { number: string } }>(
    '/api/repositories/:owner/:name/merges/:number/overview',
    async (request, reply) => {
      const resolved = resolveMerge(find, request.params);
      if (resolved.state === 'not-found') return reply.code(404).send({ error: 'Unknown merged pull request' });

      if (resolved.state === 'unavailable') return resolved.body;
      const { repository, merge } = resolved;
      const waiting = awaitingIndex(repository, merge);
      if (waiting) return waiting;
      return buildOverviewReport(repository, merge, { gitRoot, graph });
    },
  );

  app.get<{ Params: RepositoryParams & { number: string }; Querystring: { depth?: string; endpoint?: string } }>(
    '/api/repositories/:owner/:name/merges/:number/impact',
    async (request, reply) => {
      const resolved = resolveMerge(find, request.params);
      if (resolved.state === 'not-found') return reply.code(404).send({ error: 'Unknown merged pull request' });
      const { depth, endpoint } = request.query;
      if (depth !== undefined && (!/^[1-9]$/.test(depth) || Number(depth) > impactDefaults.maxDepth)) {
        return reply.code(400).send({ error: `Depth must be a whole number from 1 to ${impactDefaults.maxDepth}` });
      }
      if (endpoint !== undefined && (typeof endpoint !== 'string' || !endpoint || endpoint.length > 1000)) {
        return reply.code(400).send({ error: 'The endpoint must be the ID of a changed node' });
      }

      if (resolved.state === 'unavailable') return resolved.body;
      const { repository, merge } = resolved;
      const waiting = awaitingIndex(repository, merge);
      if (waiting) return waiting;
      return buildImpactReport(repository, merge, {
        gitRoot,
        graph,
        depth: depth === undefined ? undefined : Number(depth),
        endpoint,
      });
    },
  );

  /** Ranks evidence from one pinned revision with the baseline or hosted reranker. */
  const retrieveAtRevision = async (
    body: { repository?: unknown; revision?: unknown; question?: unknown; ranker?: unknown },
    reply: FastifyReply,
  ) => {
      const { revision, question, ranker = 'auto' } = body;
      const parsed = parseRepositoryName(body.repository);
      if (!parsed) return reply.code(400).send({ error: 'The repository must be owner/name' });
      if (!isRevision(revision)) return reply.code(400).send({ error: 'A revision is required' });
      if (!isQuestion(question)) return reply.code(400).send({ error: questionError });
      if (!isRankerChoice(ranker)) return reply.code(400).send({ error: rankerError });
      const repository = lookup(parsed);
      if (!repository) return reply.code(404).send({ error: 'Unknown repository' });

      return retrieveRevisionEvidence({
        graph,
        repository: repositoryId(repository),
        repositoryPath: localGitPath(gitRoot, repository),
        revision,
        question: question.trim(),
        limit: retrievalLimits.defaultLimit,
        ranker,
        rerank,
      });
  };

  app.post<{ Body: { repository?: unknown; merge?: unknown; revision?: unknown; question?: unknown; limit?: unknown; ranker?: unknown } | null }>(
    '/api/retrieve',
    { preHandler: limiter.guard('chat') },
    async (request, reply) => {
      const body = request.body && typeof request.body === 'object' ? request.body : {};
      if (body.revision !== undefined) return retrieveAtRevision(body, reply);
      const { repository: name, merge: number, question, limit = retrievalLimits.defaultLimit, ranker = 'auto' } = body;
      const parts = typeof name === 'string' ? name.split('/') : [];
      if (parts.length !== 2 || !parts[0] || !parts[1]) {
        return reply.code(400).send({ error: 'The repository must be given as owner/name' });
      }
      if (typeof question !== 'string' || !question.trim() || question.length > retrievalLimits.maxQuestionLength) {
        return reply.code(400).send({ error: `The question must be 1 to ${retrievalLimits.maxQuestionLength} characters` });
      }
      if (typeof limit !== 'number' || !Number.isInteger(limit) || limit < 1 || limit > retrievalLimits.maxLimit) {
        return reply.code(400).send({ error: `The limit must be a whole number from 1 to ${retrievalLimits.maxLimit}` });
      }
      if (number !== undefined && !isMergeNumber(number)) {
        return reply.code(400).send({ error: 'The merge must be a positive PR number' });
      }
      if (!isRankerChoice(ranker)) return reply.code(400).send({ error: 'The ranker must be baseline, sie or auto' });
      const repository = lookup({ owner: parts[0], name: parts[1] });
      if (!repository) return reply.code(404).send({ error: 'Unknown repository' });
      const merge = number === undefined ? undefined : repository.merges.find((candidate) => candidate.number === number);
      if (number !== undefined && !merge) return reply.code(404).send({ error: 'Unknown merged pull request' });
      return retrieveEvidence(repository, merge, question.trim(), limit, { gitRoot, graph, ranker, rerank });
    },
  );

  app.get<{ Params: RepositoryParams & { number: string }; Querystring: { path?: string } }>(
    '/api/repositories/:owner/:name/merges/:number/files',
    async (request, reply) => {
      const resolved = resolveMerge(find, request.params);
      if (resolved.state === 'not-found') return reply.code(404).send({ error: 'Unknown merged pull request' });
      const { repository, merge } = resolved;
      const { path } = request.query;
      if (typeof path !== 'string' || !path) return reply.code(400).send({ error: 'A path is required' });

      const base = {
        repository: repositoryId(repository),
        merge: merge.number,
        comparison: { before: merge.before, landed: merge.landed },
        path,
      };
      const repositoryPath = localGitPath(gitRoot, repository);
      if (!repositoryPath) {
        return {
          ...base,
          state: 'unavailable',
          reason: `No local Git data is available for ${base.repository}.`,
        };
      }
      const patch = await readFilePatch(repositoryPath, merge.before, merge.landed, path, { maxBytes: patchLimit });
      if (patch.state === 'not-changed') return reply.code(404).send({ error: 'Path is not changed by this merge' });
      return { ...base, ...patch };
    },
  );

  app.get<{
    Params: RepositoryParams;
    Querystring: { revision?: string; path?: string; start?: string; end?: string };
  }>('/api/repositories/:owner/:name/source', async (request, reply) => {
    const repository = lookup(request.params);
    if (!repository) return reply.code(404).send({ error: 'Unknown repository' });
    const { revision, path, start, end } = request.query;
    if (typeof revision !== 'string' || typeof path !== 'string' || !isTreePath(path)) {
      return reply.code(400).send({ error: 'A revision and a path inside the tree are required' });
    }
    const range = parseRange(start, end);
    if (!range) {
      return reply.code(400).send({ error: `Give start and end lines, at most ${maxSourceLines} lines apart` });
    }
    const repositoryPath = localGitPath(gitRoot, repository);
    if (!repositoryPath) {
      return reply.code(503).send({ error: `No local Git data is available for ${repositoryId(repository)}.` });
    }

    // Lines of a merge's revisions come from the files that merge fetched; nothing else is fetched here.
    const owner = repository.merges.find((merge) => isUsable(merge) && (merge.landed === revision || merge.before === revision));
    if (owner) await prepareMergeBlobs(repositoryPath, owner).catch(() => undefined);
    const result = await readSourceRange(repositoryPath, revision, path, range.start, range.end);
    if (result.state === 'ok') {
      return {
        repository: repositoryId(repository),
        revision,
        path,
        start: range.start,
        totalLines: result.totalLines,
        lines: result.lines,
      };
    }
    const code = { invalid: 400, 'not-found': 404, binary: 422, 'too-large': 413 }[result.state];
    return reply.code(code).send({ error: result.error });
  });

  app.get<{ Params: RepositoryParams; Querystring: { revision?: string; path?: string } }>(
    '/api/repositories/:owner/:name/tree',
    async (request, reply) => {
      const repository = lookup(request.params);
      if (!repository) return reply.code(404).send({ error: 'Unknown repository' });
      const { revision, path = '' } = request.query;
      if (typeof revision !== 'string' || typeof path !== 'string' || (path !== '' && !isTreePath(path))) {
        return reply.code(400).send({ error: 'A revision and a directory path inside the tree are required' });
      }
      const repositoryPath = localGitPath(gitRoot, repository);
      if (!repositoryPath) {
        return reply.code(503).send({ error: `No local Git data is available for ${repositoryId(repository)}.` });
      }
      const result = await readTreeLevel(repositoryPath, revision, path);
      if (result.state !== 'ok') return reply.code(result.state === 'invalid' ? 400 : 404).send({ error: result.error });
      return { repository: repositoryId(repository), ...result.tree };
    },
  );

  app.post<{
    Body: { repository?: unknown; merge?: unknown; path?: unknown; question?: unknown; ranker?: unknown; revision?: unknown } | null;
  }>('/api/chat', { preHandler: limiter.guard('chat') }, async (request, reply) => {
    const body = request.body && typeof request.body === 'object' ? request.body : {};
    const { question, merge: mergeNumber, path, ranker = 'auto' } = body;
    const parsed = parseRepositoryName(body.repository);
    if (!parsed) return reply.code(400).send({ error: 'The repository must be owner/name' });
    if (!isQuestion(question)) return reply.code(400).send({ error: questionError });
    if (!isRankerChoice(ranker)) return reply.code(400).send({ error: rankerError });
    if (path !== undefined && (typeof path !== 'string' || path.length > 1000 || !isTreePath(path))) {
      return reply.code(400).send({ error: 'The file must be a path inside the repository' });
    }
    if (mergeNumber !== undefined && !isMergeNumber(mergeNumber)) {
      return reply.code(400).send({ error: 'The merge must be a positive PR number' });
    }
    if (body.revision !== undefined && !isRevision(body.revision)) return reply.code(400).send({ error: 'The revision must be a commit ID' });
    const repository = lookup(parsed);
    if (!repository) return reply.code(404).send({ error: 'Unknown repository' });
    const merge = mergeNumber === undefined ? undefined : repository.merges.find((candidate) => candidate.number === mergeNumber);
    if (mergeNumber !== undefined && !merge) return reply.code(404).send({ error: 'Unknown merged pull request' });
    const revision = merge?.landed ?? body.revision ?? repository.merges.at(-1)?.landed;
    if (!revision) return reply.code(400).send({ error: 'A revision or a merged pull request is required' });

    const started = performance.now();
    const id = repositoryId(repository);
    const repositoryPath = localGitPath(gitRoot, repository);
    const ready = merge && isUsable(merge);
    const waiting = ready ? awaitingIndex(repository, merge) : undefined;
    if (waiting?.state === 'indexing') return waiting;
    const answer = await answerQuestion({
      graph,
      repository: id,
      repositoryPath,
      question,
      revision,
      merge: merge?.number,
      before: merge?.before,
      path,
      impact: ready && !waiting ? await buildImpactReport(repository, merge, { gitRoot, graph }) : undefined,
      ranker,
      rerank,
    });
    const log = chatLogs.record(answer, Math.round(performance.now() - started));
    return { id: log.id, ...answer, log: `/api/chat/${log.id}/log` };
  });

  app.get<{ Params: { id: string } }>('/api/chat/:id/log', (request, reply) => {
    const log = chatLogs.read(request.params.id);
    return log ?? reply.code(404).send({ error: 'Unknown answer' });
  });

  if (clientRoot) app.register(fastifyStatic, { root: clientRoot });

  return app;
}
