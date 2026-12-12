import type { FastifyInstance } from 'fastify';
import { AppError } from '../../errors.ts';
import { buildImpactReport } from '../../analysis/index.ts';
import { answerQuestion } from '../../chat/index.ts';
import { isTreePath } from '../../git/index.ts';
import { isUsable, localGitPath } from '../../merges/index.ts';
import { repositoryId } from '../../repositories/index.ts';
import { isMergeNumber, isQuestion, isRankerChoice, isRevision, parseRepositoryName, questionError, rankerError } from '../../retrieval/index.ts';
import type { RouteContext } from '../context.ts';

export function registerChatRoutes(app: FastifyInstance, { find, gitRoot, graph, rerank, semantic, limiter, chatLogs, awaitingIndex, queue }: RouteContext) {
  app.post<{
    Body: { repository?: unknown; merge?: unknown; path?: unknown; question?: unknown; ranker?: unknown; revision?: unknown } | null;
  }>('/api/chat', { preHandler: [limiter.guard('chat'), limiter.guard('chatDaily')] }, async (request) => {
    const body = request.body && typeof request.body === 'object' ? request.body : {};
    const { question, merge: mergeNumber, path, ranker = 'auto' } = body;
    const parsed = parseRepositoryName(body.repository);
    if (!parsed) throw new AppError('invalid', 'The repository must be owner/name');
    if (!isQuestion(question)) throw new AppError('invalid', questionError);
    if (!isRankerChoice(ranker)) throw new AppError('invalid', rankerError);
    if (path !== undefined && (typeof path !== 'string' || path.length > 1000 || !isTreePath(path))) {
      throw new AppError('invalid', 'The file must be a path inside the repository');
    }
    if (mergeNumber !== undefined && !isMergeNumber(mergeNumber)) throw new AppError('invalid', 'The merge must be a positive PR number');
    if (body.revision !== undefined && !isRevision(body.revision)) throw new AppError('invalid', 'The revision must be a commit ID');
    const repository = find(request, parsed.owner, parsed.name);
    if (!repository) throw new AppError('not-found', 'Unknown repository');
    const merge = mergeNumber === undefined ? undefined : repository.merges.find((candidate) => candidate.number === mergeNumber);
    if (mergeNumber !== undefined && !merge) throw new AppError('not-found', 'Unknown merged pull request');
    queue?.requestEmbedding(repository.owner, repository.name);
    if (merge) queue?.prioritize(repository.owner, repository.name, merge.number);
    const revision = merge?.landed ?? body.revision ?? repository.merges.at(-1)?.landed;
    if (!revision) throw new AppError('invalid', 'A revision or a merged pull request is required');

    const started = performance.now();
    const ready = merge && isUsable(merge);
    const waiting = ready ? awaitingIndex(repository, merge) : undefined;
    if ((waiting as { state?: string } | undefined)?.state === 'indexing') return waiting;
    const answer = await answerQuestion({
      graph,
      repository: repositoryId(repository),
      repositoryPath: localGitPath(gitRoot, repository),
      question,
      revision,
      merge: merge?.number,
      before: merge?.before,
      path,
      impact: ready && !waiting ? await buildImpactReport(repository, merge, { gitRoot, graph }) : undefined,
      ranker,
      rerank,
      semantic,
    });
    const log = chatLogs.record(answer, Math.round(performance.now() - started), request.visitorId);
    return { id: log.id, ...answer, log: `/api/chat/${log.id}/log` };
  });

  app.get<{ Params: { id: string } }>('/api/chat/:id/log', (request) => {
    const log = chatLogs.read(request.params.id, request.visitorId);
    if (!log) throw new AppError('not-found', 'Unknown answer');
    return log;
  });
}
