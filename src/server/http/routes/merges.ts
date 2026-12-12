import type { FastifyInstance, FastifyRequest } from 'fastify';
import { AppError } from '../../errors.ts';
import { buildImpactReport, buildOverviewReport, impactDefaults } from '../../analysis/index.ts';
import { isSourcePath } from '../../indexing/index.ts';
import { buildPrompt, promptBudget, systemPrompt } from '../../summary/index.ts';
import { type PatchHunk, indexStatusBody, localGitPath, readFilePatch, readMergeInventory, resolveMerge } from '../../merges/index.ts';
import { repositoryId } from '../../repositories/index.ts';
import type { MergeParams, RouteContext } from '../context.ts';

const statusWords = { A: 'added', D: 'deleted', M: 'modified', T: 'type changed' } as const;
const unknownMerge = () => new AppError('not-found', 'Unknown merged pull request');

export function registerMergeRoutes(app: FastifyInstance, { find, gitRoot, graph, patchLimit, awaitingIndex, limiter, semantic, queue, summaries }: RouteContext) {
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

  app.get<{ Params: MergeParams }>('/api/repositories/:owner/:name/merges/:number/overview', async (request) => {
    const resolved = resolveMerge((owner, name) => find(request, owner, name), request.params);
    if (resolved.state === 'not-found') throw unknownMerge();
    if (resolved.state === 'unavailable') return resolved.body;
    const { repository, merge } = resolved;
    return awaitingIndex(repository, merge) ?? buildOverviewReport(repository, merge, { gitRoot, graph });
  });

  /**
   * The written summary of a merge. It is generated on first open and cached by merge revision; `regenerate`
   * writes a new one. Every outcome other than `ready` tells the client to show the computed overview.
   */
  const summary = (regenerate: boolean) => async (request: FastifyRequest<{ Params: MergeParams }>) => {
    const resolved = resolveMerge((owner, name) => find(request, owner, name), request.params);
    if (resolved.state === 'not-found') throw unknownMerge();
    const fallback = { state: 'fallback', reason: 'unavailable', message: 'The summary is unavailable; showing the computed overview' };
    if (resolved.state === 'unavailable' || !summaries) return fallback;
    const { repository, merge } = resolved;
    if (awaitingIndex(repository, merge)) return fallback;
    const id = repositoryId(repository);
    const outcome = await summaries.summarize({
      repository: id,
      merge: merge.number,
      before: merge.before,
      landed: merge.landed,
      regenerate,
      takeVisitorCap: () => limiter.takeDaily('overviewDaily', request),
      prepare: async () => {
        const inventory = await readMergeInventory(gitRoot, repository, merge);
        const repositoryPath = localGitPath(gitRoot, repository);
        if (inventory.state !== 'available' || !repositoryPath) return undefined;
        const impact = await buildImpactReport(repository, merge, { gitRoot, graph });
        const ordered = [...inventory.files].sort((a, b) => Number(isSourcePath(b.path)) - Number(isSourcePath(a.path)));
        const hunks = new Map<string, PatchHunk[]>();
        for (const file of ordered.slice(0, promptBudget.hunkFiles)) {
          const patch = await readFilePatch(repositoryPath, merge.before, merge.landed, file.path, { maxBytes: patchLimit });
          if (patch.state === 'available') hunks.set(file.path, patch.hunks);
        }
        const files = ordered.map((file) => ({ path: file.path, status: statusWords[file.status] }));
        return {
          paths: new Set(files.map((file) => file.path)),
          system: systemPrompt,
          prompt: buildPrompt({
            repository: id,
            merge: { number: merge.number, title: merge.title, author: merge.author, mergedAt: merge.mergedAt },
            files,
            hunks,
            impact,
          }),
        };
      },
    });
    return { repository: id, merge: merge.number, ...outcome };
  };
  app.get<{ Params: MergeParams }>('/api/repositories/:owner/:name/merges/:number/overview/summary', summary(false));
  app.post<{ Params: MergeParams }>('/api/repositories/:owner/:name/merges/:number/overview/summary', summary(true));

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
