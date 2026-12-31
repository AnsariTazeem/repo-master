import type { FastifyInstance, FastifyRequest } from 'fastify';
import { AppError } from '../../errors.ts';
import { buildImpactReport, buildOverviewReport, impactDefaults } from '../../analysis/index.ts';
import { commitPattern } from '../../git/index.ts';
import { summaryInput } from '../../views/index.ts';
import { indexStatusBody, localGitPath, readFilePatch, readMergeInventory, resolveMergeSelection } from '../../merges/index.ts';
import { repositoryId } from '../../repositories/index.ts';
import { encodeBody, matchesTag } from '../view-response.ts';
import type { MergeParams, RouteContext } from '../context.ts';

const unknownMerge = () => new AppError('not-found', 'Unknown merged pull request');

/** Keep only exact full commit IDs in a strict unavailable patch response. */
const exactPatchPin = (value: unknown): string =>
  typeof value === 'string' && (value.length === 40 || value.length === 64) && commitPattern.test(value) ? value : '';

export function registerMergeRoutes(app: FastifyInstance, { findMerge, gitRoot, graph, patchLimit, awaitingIndex, limiter, semantic, queue, summaries, views, access }: RouteContext) {
  // Direct links read one exact merge, even when it is outside the displayed history page.
  app.get<{ Params: MergeParams }>('/api/repositories/:owner/:name/merges/:number', (request) => {
    const resolved = resolveMergeSelection((owner,name,number)=>findMerge(request,owner,name,number), request.params);
    if (resolved.state === 'not-found') throw unknownMerge();
    return { merge: { ...resolved.merge, status: resolved.merge.status ?? 'ready' } };
  });

  app.get<{ Params: MergeParams }>('/api/repositories/:owner/:name/merges/:number/inventory', async (request) => {
    const resolved = resolveMergeSelection((owner,name,number)=>findMerge(request,owner,name,number), request.params);
    if (resolved.state === 'not-found') throw unknownMerge();
    if (resolved.state === 'unavailable') return resolved.body;
    queue?.prioritize(resolved.repository.owner, resolved.repository.name, resolved.merge.number);
    return readMergeInventory(gitRoot, resolved.repository, resolved.merge);
  });

  app.get<{ Params: MergeParams }>('/api/repositories/:owner/:name/merges/:number/status', async (request) => {
    const resolved = resolveMergeSelection((owner,name,number)=>findMerge(request,owner,name,number), request.params);
    if (resolved.state === 'not-found') throw unknownMerge();
    if (resolved.state === 'unavailable') {
      const { repository, merge } = resolved;
      if (merge.status === 'failed') {
        return { repository: repositoryId(repository), merge: merge.number, status: 'failed', reason: resolved.body.reason };
      }
      throw new AppError('conflict', resolved.body.reason);
    }
    if (resolved.merge.index?.status === 'inventory-ready')
      queue?.reindexStale(resolved.repository.owner, resolved.repository.name, resolved.merge.number);
    queue?.prioritize(resolved.repository.owner, resolved.repository.name, resolved.merge.number);
    const embedding = semantic?.progress(repositoryId(resolved.repository), resolved.merge.landed);
    return { ...indexStatusBody(resolved.repository, resolved.merge), ...(embedding ? { embedding } : {}) };
  });

  app.get<{ Params: MergeParams }>('/api/repositories/:owner/:name/merges/:number/overview', async (request) => {
    const resolved = resolveMergeSelection((owner,name,number)=>findMerge(request,owner,name,number), request.params);
    if (resolved.state === 'not-found') throw unknownMerge();
    if (resolved.state === 'unavailable') return resolved.body;
    const { repository, merge } = resolved;
    return awaitingIndex(repository, merge) ?? buildOverviewReport(repository, merge, { gitRoot, graph });
  });

  /**
   * Everything the merge page shows in one reply: status, changed files, overview, impact and the written summary.
   * A summary that is still being written is reported as pending while the other parts are complete.
   */
  app.get<{ Params: MergeParams }>('/api/repositories/:owner/:name/merges/:number/view', async (request, reply) => {
    const resolved = resolveMergeSelection((owner,name,number)=>findMerge(request,owner,name,number), request.params);
    if (resolved.state === 'not-found') throw unknownMerge();
    if (resolved.state === 'unavailable') return resolved.body;
    const { repository, merge } = resolved;
    queue?.prioritize(repository.owner, repository.name, merge.number);
    const result = await views.view(repository, merge, { takeVisitorCap: () => limiter.takeOverview(request) });
    const body = await encodeBody(JSON.stringify(result.view), request.headers['accept-encoding']);
    reply
      .header('content-type', 'application/json; charset=utf-8')
      .header('vary', 'accept-encoding, cookie')
      .header('etag', body.etag)
      .header('cache-control', 'private, no-cache')
      .header('server-timing', [
        `view;desc="${result.source}";dur=${Math.round(result.computeMs * 10) / 10}`,
        ...(result.partMs
          ? [
              `files;dur=${Math.round(result.partMs.files * 10) / 10}`,
              `overview;dur=${Math.round(result.partMs.overview * 10) / 10}`,
              `impact;dur=${Math.round(result.partMs.impact * 10) / 10}`,
            ]
          : []),
      ].join(', '));
    if (matchesTag(request.headers['if-none-match'], body.etag)) return reply.code(304).send();
    if (body.encoding) reply.header('content-encoding', body.encoding);
    return reply.send(body.payload);
  });

  /**
   * The written summary of a merge. It is generated on first open and cached by merge revision; `regenerate`
   * writes a new one. Every outcome other than `ready` tells the client to show the computed overview.
   */
  const summary = (regenerate: boolean) => async (request: FastifyRequest<{ Params: MergeParams }>) => {
    const resolved = resolveMergeSelection((owner,name,number)=>findMerge(request,owner,name,number), request.params);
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
      takeVisitorCap: () => limiter.takeOverview(request),
      prepare: summaryInput(repository, merge, { gitRoot, graph, patchLimit }),
    });
    return { repository: id, merge: merge.number, ...outcome };
  };
  app.get<{ Params: MergeParams }>('/api/repositories/:owner/:name/merges/:number/overview/summary', summary(false));
  app.post<{ Params: MergeParams }>('/api/repositories/:owner/:name/merges/:number/overview/summary', summary(true));

  app.get<{ Params: MergeParams; Querystring: { depth?: string; endpoint?: string } }>(
    '/api/repositories/:owner/:name/merges/:number/impact',
    async (request) => {
      const resolved = resolveMergeSelection((owner,name,number)=>findMerge(request,owner,name,number), request.params);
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
    const resolved = resolveMergeSelection((owner,name,number)=>findMerge(request,owner,name,number), request.params);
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
    if (access) {
      const comparison = { before: exactPatchPin(merge.before), landed: exactPatchPin(merge.landed) };
      // The selected merge itself must have a usable, pinned comparison.
      // Resident objects or another merge with the same pins are not enough.
      if ((merge.status !== 'ready' && merge.status !== 'partial') || !comparison.before || !comparison.landed) {
        return { ...base, comparison, state: 'unavailable', reason: 'The merged pull request comparison is not available.' };
      }
    }
    const repositoryPath = localGitPath(gitRoot, repository);
    if (!repositoryPath) {
      return { ...base, state: 'unavailable', reason: `No local Git data is available for ${base.repository}.` };
    }
    const patch = await readFilePatch(repositoryPath, merge.before, merge.landed, path, { maxBytes: patchLimit });
    if (patch.state === 'not-changed') throw new AppError('not-found', 'Path is not changed by this merge');
    return { ...base, ...patch };
  });
}
