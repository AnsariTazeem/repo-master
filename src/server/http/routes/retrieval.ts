import type { FastifyInstance, FastifyRequest } from 'fastify';
import { assertRequiredRepositoryFence } from '../../access/index.ts';
import { AppError } from '../../errors.ts';
import { localGitPath } from '../../merges/index.ts';
import { repositoryId } from '../../repositories/index.ts';
import { isMergeNumber, isQuestion, isRankerChoice, isRevision, parseRepositoryName, questionError, rankerError, retrievalLimits, retrieveEvidence, retrieveRevisionEvidence } from '../../retrieval/index.ts';
import type { RouteContext } from '../context.ts';

type RetrieveBody = { repository?: unknown; merge?: unknown; revision?: unknown; question?: unknown; limit?: unknown; ranker?: unknown };

export function registerRetrievalRoutes(app: FastifyInstance, { find, gitRoot, graph, rerank, semantic, limiter, queue, access }: RouteContext) {
  /** Ranks evidence from one pinned revision with the baseline or hosted reranker. */
  const retrieveAtRevision = (request: FastifyRequest, body: RetrieveBody) => {
    const { revision, question, ranker = 'auto' } = body;
    const parsed = parseRepositoryName(body.repository);
    if (!parsed) throw new AppError('invalid', 'The repository must be owner/name');
    if (!isRevision(revision)) throw new AppError('invalid', 'A revision is required');
    if (!isQuestion(question)) throw new AppError('invalid', questionError);
    if (!isRankerChoice(ranker)) throw new AppError('invalid', rankerError);
    const work = () => {
      const repository = find(request, parsed.owner, parsed.name);
      if (!repository) throw new AppError('not-found', 'Unknown repository');
      queue?.requestEmbedding(repository.owner, repository.name);
      return retrieveRevisionEvidence({
        graph,
        repository: repositoryId(repository),
        repositoryPath: localGitPath(gitRoot, repository),
        revision,
        question: question.trim(),
        limit: retrievalLimits.defaultLimit,
        ranker,
        rerank,
        semantic,
      });
    };
    return access ? access.run(request, parsed.owner, parsed.name, work) : work();
  };

  app.post<{ Body: RetrieveBody | null }>('/api/retrieve', { preHandler: limiter.guard('chat') }, async (request) => {
    const body = request.body && typeof request.body === 'object' ? request.body : {};
    if (body.revision !== undefined) return retrieveAtRevision(request, body);
    const { repository: name, merge: number, question, limit = retrievalLimits.defaultLimit, ranker = 'auto' } = body;
    const parts = typeof name === 'string' ? name.split('/') : [];
    if (parts.length !== 2 || !parts[0] || !parts[1]) throw new AppError('invalid', 'The repository must be given as owner/name');
    if (typeof question !== 'string' || !question.trim() || question.length > retrievalLimits.maxQuestionLength) {
      throw new AppError('invalid', `The question must be 1 to ${retrievalLimits.maxQuestionLength} characters`);
    }
    if (typeof limit !== 'number' || !Number.isInteger(limit) || limit < 1 || limit > retrievalLimits.maxLimit) {
      throw new AppError('invalid', `The limit must be a whole number from 1 to ${retrievalLimits.maxLimit}`);
    }
    if (number !== undefined && !isMergeNumber(number)) throw new AppError('invalid', 'The merge must be a positive PR number');
    if (!isRankerChoice(ranker)) throw new AppError('invalid', 'The ranker must be baseline, sie or auto');
    const work = () => {
      const repository = find(request, parts[0], parts[1]);
      if (!repository) throw new AppError('not-found', 'Unknown repository');
      const merge = number === undefined ? undefined : repository.merges.find((candidate) => candidate.number === number);
      if (number !== undefined && !merge) throw new AppError('not-found', 'Unknown merged pull request');
      const { owner, name: repositoryName } = repository;
      const mergeNumber = merge?.number;
      return retrieveEvidence(repository, merge, question.trim(), limit, {
        gitRoot, graph, ranker, rerank, semantic,
        onAdmitted: () => {
          queue?.requestEmbedding(owner, repositoryName);
          if (mergeNumber !== undefined) {
            assertRequiredRepositoryFence();
            queue?.prioritize(owner, repositoryName, mergeNumber);
          }
        },
      });
    };
    return access ? access.run(request, parts[0], parts[1], work) : work();
  });
}
