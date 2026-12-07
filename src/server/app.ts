import fastifyStatic from '@fastify/static';
import { existsSync } from 'node:fs';
import fastify, { type FastifyReply } from 'fastify';
import {
  defaultCatalog,
  findMerge,
  findRepository,
  listRepositories,
  repositoryId,
  type CatalogSource,
  type RepositoryRecord,
} from './merges/catalog.ts';
import type { ImportService } from './imports/service.ts';
import { RequestError } from './imports/repository-url.ts';
import { readFilePatch } from './git/file-patch.ts';
import { isTreePath, maxSourceLines, parseRange, readSourceRange } from './git/source-range.ts';
import { localRepositoryPath, readMergeInventory } from './merges/inventory.ts';
import type { GraphStore } from './graph/graph-store.ts';
import { buildImpactReport } from './impact/report.ts';
import { buildOverviewReport } from './overview/report.ts';
import { impactDefaults } from './impact/traverse.ts';
import { buildEvidencePool } from './retrieval/pool.ts';
import { answerQuestion } from './chat/answer.ts';
import { createChatLogs } from './chat/log.ts';
import { indexRevision } from './graph/index-revision.ts';
import { isRankerChoice, rankEvidence, type RankOptions } from './retrieval/rank.ts';
import { rankerName } from './retrieval/scoped-rank.ts';
import { retrievalLimits, retrieveEvidence } from './retrieval/retrieve.ts';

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
  /** Revision-pinned graph snapshots used for impact analysis; without it changes stay file-level. */
  graph?: GraphStore;
  /** Largest patch, in bytes, returned for one file. */
  patchLimit?: number;
  /** Settings for the hosted reranker, mainly a replacement `fetch` for tests. */
  rerank?: RankOptions;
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
  graph,
  patchLimit,
  rerank,
}: AppOptions = {}) {
  const app = fastify();
  const source: CatalogSource = store ?? { repositories: () => catalog };
  const chatLogs = createChatLogs();
  const lookup = ({ owner, name }: RepositoryParams) => findRepository(source, owner, name);

  app.get('/api/health', () => ({ status: 'ok' }));

  const summarize = (repository: RepositoryRecord) => ({
    id: repositoryId(repository),
    owner: repository.owner,
    name: repository.name,
    defaultBranch: repository.defaultBranch,
    status: !repository.status || repository.status === 'active' ? 'ready' : repository.status,
    ...(repository.failureReason ? { failureReason: repository.failureReason } : {}),
  });

  app.get('/api/repositories', () => ({ repositories: listRepositories(source).map(summarize) }));

  app.post<{ Body: { url?: unknown; branch?: unknown } | null }>('/api/repositories', async (request, reply) => {
    if (!imports) return reply.code(501).send({ error: 'Importing repositories is not enabled.' });
    try {
      const body = request.body && typeof request.body === 'object' ? request.body : {};
      return reply.code(202).send({ repository: await imports.submit(body) });
    } catch (error) {
      if (error instanceof RequestError) return reply.code(error.status).send({ error: error.message });
      throw error;
    }
  });

  app.get<{ Params: RepositoryParams }>('/api/repositories/:owner/:name/merges', (request, reply) => {
    const repository = lookup(request.params);
    if (!repository) return reply.code(404).send({ error: 'Unknown repository' });

    return {
      repository: repositoryId(repository),
      defaultBranch: repository.defaultBranch,
      status: summarize(repository).status,
      merges: repository.merges.map(({ number, url, before, landed, basis, status, reason, label }) => ({
        number,
        url,
        before,
        landed,
        ...(basis ? { basis } : {}),
        status: status ?? 'ready',
        ...(reason ? { reason } : {}),
        ...(label ? { label } : {}),
      })),
    };
  });

  app.get<{ Params: RepositoryParams & { number: string } }>(
    '/api/repositories/:owner/:name/merges/:number/inventory',
    async (request, reply) => {
      const repository = lookup(request.params);
      const merge = /^[1-9]\d*$/.test(request.params.number)
        ? repository?.merges.find((candidate) => candidate.number === Number(request.params.number))
        : undefined;
      if (!repository || !merge) return reply.code(404).send({ error: 'Unknown merged pull request' });

      if (merge.status && merge.status !== 'ready' && merge.status !== 'partial') {
        return {
          repository: repositoryId(repository),
          merge: merge.number,
          comparison: { before: merge.before, landed: merge.landed },
          state: 'unavailable',
          reason: merge.reason ?? 'This merged PR has not finished importing.',
        };
      }
      return readMergeInventory(gitRoot, repository, merge);
    },
  );

  app.get<{ Params: RepositoryParams & { number: string } }>(
    '/api/repositories/:owner/:name/merges/:number/overview',
    async (request, reply) => {
      const repository = lookup(request.params);
      const merge = /^[1-9]\d*$/.test(request.params.number)
        ? repository?.merges.find((candidate) => candidate.number === Number(request.params.number))
        : undefined;
      if (!repository || !merge) return reply.code(404).send({ error: 'Unknown merged pull request' });

      if (merge.status && merge.status !== 'ready' && merge.status !== 'partial') {
        return {
          repository: repositoryId(repository),
          merge: merge.number,
          comparison: { before: merge.before, landed: merge.landed },
          state: 'unavailable',
          reason: merge.reason ?? 'This merged PR has not finished importing.',
        };
      }
      return buildOverviewReport(repository, merge, { gitRoot, graph });
    },
  );

  app.get<{ Params: RepositoryParams & { number: string }; Querystring: { depth?: string; endpoint?: string } }>(
    '/api/repositories/:owner/:name/merges/:number/impact',
    async (request, reply) => {
      const repository = lookup(request.params);
      const merge = /^[1-9]\d*$/.test(request.params.number)
        ? repository?.merges.find((candidate) => candidate.number === Number(request.params.number))
        : undefined;
      if (!repository || !merge) return reply.code(404).send({ error: 'Unknown merged pull request' });
      const { depth, endpoint } = request.query;
      if (depth !== undefined && (!/^[1-9]$/.test(depth) || Number(depth) > impactDefaults.maxDepth)) {
        return reply.code(400).send({ error: `Depth must be a whole number from 1 to ${impactDefaults.maxDepth}` });
      }
      if (endpoint !== undefined && (typeof endpoint !== 'string' || !endpoint || endpoint.length > 1000)) {
        return reply.code(400).send({ error: 'The endpoint must be the ID of a changed node' });
      }

      if (merge.status && merge.status !== 'ready' && merge.status !== 'partial') {
        return {
          repository: repositoryId(repository),
          merge: merge.number,
          comparison: { before: merge.before, landed: merge.landed },
          state: 'unavailable',
          reason: merge.reason ?? 'This merged PR has not finished importing.',
        };
      }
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
      const [owner, name, ...rest] = typeof body.repository === 'string' ? body.repository.split('/') : [];
      if (!owner || !name || rest.length) return reply.code(400).send({ error: 'The repository must be owner/name' });
      if (typeof revision !== 'string') return reply.code(400).send({ error: 'A revision is required' });
      if (typeof question !== 'string' || !question.trim() || question.length > 1000) {
        return reply.code(400).send({ error: 'A question of at most 1000 characters is required' });
      }
      if (!isRankerChoice(ranker)) return reply.code(400).send({ error: 'The ranker must be baseline, sie or auto' });
      const repository = lookup({ owner, name });
      if (!repository) return reply.code(404).send({ error: 'Unknown repository' });

      const id = repositoryId(repository);
      const pool = await buildEvidencePool({
        graph,
        repository: id,
        repositoryPath: gitRoot && existsSync(localRepositoryPath(gitRoot, repository)) ? localRepositoryPath(gitRoot, repository) : undefined,
        revision,
        question,
      });
      if (pool.state === 'unavailable') return { repository: id, revision, question, state: 'unavailable', reason: pool.reason };

      const ranked = await rankEvidence(question, pool.items.map(({ id, name, path, text }) => ({ id, text: `${path}\n${name}\n${text}` })), ranker, rerank);
      const byId = new Map(pool.items.map((item) => [item.id, item]));
      return {
        repository: id,
        revision,
        question,
        state: 'available',
        ranker: ranked.ranker,
        baseline: rankerName,
        evidence: ranked.ids.map((evidenceId, index) => ({ rank: index + 1, ...byId.get(evidenceId)! })),
      };
  };

  app.post<{ Body: { repository?: unknown; merge?: unknown; revision?: unknown; question?: unknown; limit?: unknown; ranker?: unknown } | null }>(
    '/api/retrieve',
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
      if (number !== undefined && (typeof number !== 'number' || !Number.isInteger(number) || number < 1)) {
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
      const repository = lookup(request.params);
      const merge = /^[1-9]\d*$/.test(request.params.number)
        ? repository?.merges.find((candidate) => candidate.number === Number(request.params.number))
        : undefined;
      if (!repository || !merge) return reply.code(404).send({ error: 'Unknown merged pull request' });
      const { path } = request.query;
      if (typeof path !== 'string' || !path) return reply.code(400).send({ error: 'A path is required' });

      const base = {
        repository: repositoryId(repository),
        merge: merge.number,
        comparison: { before: merge.before, landed: merge.landed },
        path,
      };
      const repositoryPath = gitRoot && localRepositoryPath(gitRoot, repository);
      if (!repositoryPath || !existsSync(repositoryPath)) {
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
    const repositoryPath = gitRoot && localRepositoryPath(gitRoot, repository);
    if (!repositoryPath || !existsSync(repositoryPath)) {
      return reply.code(503).send({ error: `No local Git data is available for ${repositoryId(repository)}.` });
    }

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

  app.post<{
    Body: { repository?: unknown; merge?: unknown; path?: unknown; question?: unknown; ranker?: unknown; revision?: unknown } | null;
  }>('/api/chat', async (request, reply) => {
    const body = request.body && typeof request.body === 'object' ? request.body : {};
    const { question, merge: mergeNumber, path, ranker = 'auto' } = body;
    const [owner, name, ...rest] = typeof body.repository === 'string' ? body.repository.split('/') : [];
    if (!owner || !name || rest.length) return reply.code(400).send({ error: 'The repository must be owner/name' });
    if (typeof question !== 'string' || !question.trim() || question.length > 1000) {
      return reply.code(400).send({ error: 'A question of at most 1000 characters is required' });
    }
    if (!isRankerChoice(ranker)) return reply.code(400).send({ error: 'The ranker must be baseline, sie or auto' });
    if (path !== undefined && (typeof path !== 'string' || !isTreePath(path))) {
      return reply.code(400).send({ error: 'The file must be a path inside the repository' });
    }
    if (body.revision !== undefined && typeof body.revision !== 'string') return reply.code(400).send({ error: 'The revision must be a commit ID' });
    const repository = lookup({ owner, name });
    if (!repository) return reply.code(404).send({ error: 'Unknown repository' });
    const merge = mergeNumber === undefined ? undefined : repository.merges.find((candidate) => candidate.number === mergeNumber);
    if (mergeNumber !== undefined && !merge) return reply.code(404).send({ error: 'Unknown merged pull request' });
    const revision = merge?.landed ?? body.revision ?? repository.merges.at(-1)?.landed;
    if (!revision) return reply.code(400).send({ error: 'A revision or a merged pull request is required' });

    const started = performance.now();
    const id = repositoryId(repository);
    const repositoryPath = gitRoot && localRepositoryPath(gitRoot, repository);
    const ready = merge && (!merge.status || merge.status === 'ready' || merge.status === 'partial');
    if (!merge && graph && repositoryPath && existsSync(repositoryPath) && !graph.findSnapshot({ repository: id, commit: revision })) {
      await indexRevision({ graph, repositoryPath, repository: id, commit: revision }).catch(() => undefined);
    }
    const answer = await answerQuestion({
      graph,
      repository: id,
      repositoryPath: repositoryPath && existsSync(repositoryPath) ? repositoryPath : undefined,
      question,
      revision,
      merge: merge?.number,
      before: merge?.before,
      path,
      impact: ready ? await buildImpactReport(repository, merge, { gitRoot, graph }) : undefined,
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
