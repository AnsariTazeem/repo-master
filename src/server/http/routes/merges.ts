import type { FastifyInstance } from 'fastify';
import { AppError } from '../../errors.ts';
import { buildImpactReport, buildOverviewReport, impactDefaults } from '../../analysis/index.ts';
import { indexStatusBody, localGitPath, readFilePatch, readMergeInventory, resolveMerge } from '../../merges/index.ts';
import { repositoryId } from '../../repositories/index.ts';
import type { MergeParams, RouteContext } from '../context.ts';

const unknownMerge = () => new AppError('not-found', 'Unknown merged pull request');

export function registerMergeRoutes(app: FastifyInstance, { find, gitRoot, graph, patchLimit, awaitingIndex, limiter, semantic, queue }: RouteContext) {
  app.get<{ Params: MergeParams }>('/api/repositories/:owner/:name/merges/:number/inventory', async (request) => {
    const resolved = resolveMerge((owner, name) => find(request, owner, name), request.params);
    if (resolved.state === 'not-found') throw unknownMerge();
    if (resolved.state === 'unavailable') return resolved.body;
    queue?.prioritize(resolved.repository.owner, resolved.repository.name, resolved.merge.number);
    return readMergeInventory(gitRoot, resolved.repository, resolved.merge);
  });

  app.get<{ Params: MergeParams }>('/api/repositories/:owner/:name/merges/:number/status', async (request) => {
    const resolved = resolveMerge((owner, name) => find(request, owner, name), request.params);
    if (resolved.state === 'not-found') throw unknownMerge();
    if (resolved.state === 'unavailable') {
      const { repository, merge } = resolved;
      if (merge.status === 'failed') {
        return { repository: repositoryId(repository), merge: merge.number, status: 'failed', reason: resolved.body.reason };
      }
      throw new AppError('conflict', resolved.body.reason);
    }
    queue?.prioritize(resolved.repository.owner, resolved.repository.name, resolved.merge.number);
    const embedding = semantic?.progress(repositoryId(resolved.repository), resolved.merge.landed);
    return { ...indexStatusBody(resolved.repository, resolved.merge), ...(embedding ? { embedding } : {}) };
  });

  app.get<{ Params: MergeParams }>('/api/repositories/:owner/:name/merges/:number/overview', { preHandler: limiter.guard('overviewDaily') }, async (request) => {
    const resolved = resolveMerge((owner, name) => find(request, owner, name), request.params);
    if (resolved.state === 'not-found') throw unknownMerge();
    if (resolved.state === 'unavailable') return resolved.body;
    const { repository, merge } = resolved;
    return awaitingIndex(repository, merge) ?? buildOverviewReport(repository, merge, { gitRoot, graph });
  });

  app.get<{ Params: MergeParams; Querystring: { depth?: string; endpoint?: string } }>(
    '/api/repositories/:owner/:name/merges/:number/impact',
    async (request) => {
      const resolved = resolveMerge((owner, name) => find(request, owner, name), request.params);
      if (resolved.state === 'not-found') throw unknownMerge();
      const { depth, endpoint } = request.query;
      if (depth !== undefined && (!/^[1-9]$/.test(depth) || Number(depth) > impactDefaults.maxDepth)) {
        throw new AppError('invalid', `Depth must be a whole number from 1 to ${impactDefaults.maxDepth}`);
      }
      if (endpoint !== undefined && (typeof endpoint !== 'string' || !endpoint || endpoint.length > 1000)) {
        throw new AppError('invalid', 'The endpoint must be the ID of a changed node');
      }
      if (resolved.state === 'unavailable') return resolved.body;
      const { repository, merge } = resolved;
      return (
        awaitingIndex(repository, merge) ??
        buildImpactReport(repository, merge, { gitRoot, graph, depth: depth === undefined ? undefined : Number(depth), endpoint })
      );
    },
  );

  app.get<{ Params: MergeParams; Querystring: { path?: string } }>('/api/repositories/:owner/:name/merges/:number/files', async (request) => {
    const resolved = resolveMerge((owner, name) => find(request, owner, name), request.params);
    if (resolved.state === 'not-found') throw unknownMerge();
    const { repository, merge } = resolved;
    const { path } = request.query;
    if (typeof path !== 'string' || !path) throw new AppError('invalid', 'A path is required');

    const base = {
      repository: repositoryId(repository),
      merge: merge.number,
      comparison: { before: merge.before, landed: merge.landed },
      path,
    };
    const repositoryPath = localGitPath(gitRoot, repository);
    if (!repositoryPath) {
      return { ...base, state: 'unavailable', reason: `No local Git data is available for ${base.repository}.` };
    }
    const patch = await readFilePatch(repositoryPath, merge.before, merge.landed, path, { maxBytes: patchLimit });
    if (patch.state === 'not-changed') throw new AppError('not-found', 'Path is not changed by this merge');
    return { ...base, ...patch };
  });
}
