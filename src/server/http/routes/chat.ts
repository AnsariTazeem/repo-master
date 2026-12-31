import type { FastifyInstance } from 'fastify';
import { AppError } from '../../errors.ts';
import { buildImpactReport } from '../../analysis/index.ts';
import { answerQuestion, asksForRepositoryOverview, redactByRules, runChat, type HistoryTurn } from '../../chat/index.ts';
import { securityHeaders } from '../security.ts';
import { repositoryAccessReason } from '../repository-access.ts';
import { isTreePath } from '../../git/index.ts';
import { isUsable, localGitPath } from '../../merges/index.ts';
import { repositoryId } from '../../repositories/index.ts';
import { isMergeNumber, isQuestion, isRankerChoice, isRevision, parseRepositoryName, questionError, rankerError } from '../../retrieval/index.ts';
import type { RouteContext } from '../context.ts';
import { assertCataloguedRevision } from './catalogued-revision.ts';

const maxMessages = 24;
const maxMessageChars = 2000;

/** The conversation sent with a message: user and assistant turns, size-capped; undefined when malformed. */
function parseHistory(value: unknown): HistoryTurn[] | undefined {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > maxMessages) return undefined;
  const turns: HistoryTurn[] = [];
  for (const entry of value as { role?: unknown; content?: unknown }[]) {
    if ((entry?.role !== 'user' && entry?.role !== 'assistant') || typeof entry.content !== 'string') return undefined;
    turns.push({ role: entry.role, content: redactByRules(entry.content).slice(0, maxMessageChars) });
  }
  return turns;
}

export function registerChatRoutes(app: FastifyInstance, { find, gitRoot, graph, rerank, semantic, limiter, chatLogs, awaitingIndex, chat, queue, access }: RouteContext) {
  app.post<{
    Body: { repository?: unknown; merge?: unknown; path?: unknown; question?: unknown; ranker?: unknown; revision?: unknown; messages?: unknown; stream?: unknown } | null;
  }>('/api/chat', { preHandler: [limiter.guard('chat'), limiter.guard('chatDaily')] }, async (request, reply) => {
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
    const work = async () => {
      const repository = find(request, parsed.owner, parsed.name);
      if (!repository) throw new AppError('not-found', 'Unknown repository');
      const merge = mergeNumber === undefined ? undefined : repository.merges.find((candidate) => candidate.number === mergeNumber);
      if (mergeNumber !== undefined && !merge) throw new AppError('not-found', 'Unknown merged pull request');
      const suppliedRevision = typeof body.revision === 'string' ? body.revision : undefined;
      const revision = merge?.landed ?? suppliedRevision ?? repository.headRevision ?? repository.merges.at(-1)?.landed;
      // Both explicit input and the effective implicit selection require authority.
      if (access && suppliedRevision !== undefined) assertCataloguedRevision(repository, suppliedRevision);
      if (!revision) throw new AppError('invalid', 'A revision or a merged pull request is required');
      if (access) {
        if (merge) {
          // A queued or failed PR cannot confer comparison authority, even
          // when its landed pin happens to coincide with another usable role.
          if (!isUsable(merge)) throw new AppError('not-found', 'Unknown revision');
          assertCataloguedRevision(repository, merge.landed);
          assertCataloguedRevision(repository, merge.before);
        } else if (revision !== suppliedRevision) assertCataloguedRevision(repository, revision);
      }
      queue?.requestEmbedding(repository.owner, repository.name);
      if (merge) queue?.prioritize(repository.owner, repository.name, merge.number);

      const history = parseHistory(body.messages);
      if (!history) throw new AppError('invalid', 'The conversation must be a list of at most 24 messages');
      const streaming = body.stream === true || String(request.headers.accept ?? '').includes('text/event-stream');

      const logScope = access?.logScope(request, parsed.owner, parsed.name);
      const assert = () => access?.assert(request);
      const started = performance.now();
      const ready = merge && isUsable(merge);
      const broad = streaming && asksForRepositoryOverview(question);
      const waiting = ready && !broad ? awaitingIndex(repository, merge) : undefined;
      if ((waiting as { state?: string } | undefined)?.state === 'indexing') return waiting;
      if (streaming) {
        // The reply is a stream of server-sent events; a closed connection cancels the model call.
        const controller = new AbortController();
        const deadline = access?.signal(request, parsed.owner, parsed.name);
        const metadata = access?.currentMetadata(request, parsed.owner, parsed.name);
        assert();
        reply.hijack();
        reply.raw.on('close', () => controller.abort());
        reply.raw.writeHead(200, { ...securityHeaders, 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-store', 'x-accel-buffering': 'no', vary:'cookie',
          ...(metadata ? {'x-repository-scope':metadata.accessScope} : {}) });
        let denied = false;
        const send = (event: object) => {
          if (!reply.raw.writableEnded && !reply.raw.destroyed) reply.raw.write(`data: ${JSON.stringify(event)}\n\n`);
        };
        const closeDenied = (reason:'verify'|'reopen'='verify') => {
          if (denied) return;
          denied = true;
          controller.abort();
          send({type:'error',access:reason,message:reason==='reopen'
            ? 'Reopen this saved repository before continuing.'
            : 'Verify that this repository is still public to continue.'});
          if (!reply.raw.writableEnded && !reply.raw.destroyed) reply.raw.end();
        };
        const write = (event: object) => {
          if (denied) return;
          try { assert(); } catch (error) { closeDenied(repositoryAccessReason(error)??'verify'); return; }
          send(event);
        };
        const deadlineDenied=()=>closeDenied();
        deadline?.addEventListener('abort',deadlineDenied,{once:true});
        if (deadline?.aborted) deadlineDenied();
        let failed = false;
        let impact: Promise<Awaited<ReturnType<typeof buildImpactReport>> | undefined> | undefined;
        try {
          if (denied) return reply;
          const outcome = await runChat(
            {
              strictComparisonReads: !!access,
              question,
              history,
              repository,
              repositoryId: repositoryId(repository),
              repositoryPath: localGitPath(gitRoot, repository),
              gitRoot,
              graph,
              revision,
              merge,
              path,
              impact: ready && !waiting ? () => (impact ??= buildImpactReport(repository, merge, { gitRoot, graph })) : undefined,
              search: { ranker, rerank, semantic },
            },
            chat ?? {},
            (event) => {
              // The log entry exists before the final event so the client can link to it.
              if (event.type === 'done') return;
              if (event.type === 'error') failed = true;
              write(event);
            },
            controller.signal,
          );
          if (denied || controller.signal.aborted) return reply;
          assert();
          const log = chatLogs.record(outcome.answer, Math.round(performance.now() - started), request.visitorId, logScope);
          if (!failed) write({ type: 'done', id: log.id, log: `/api/chat/${log.id}/log`, mode: outcome.mode, unverified: outcome.answer.unverified, ranker: outcome.answer.ranker });
          return reply;
        } catch {
          if (access) {
            // Never serialize raw provider or Git errors after the response was hijacked.
            try { assert(); send({type:'error',message:'The question could not be answered.'}); }
            catch(error) { closeDenied(repositoryAccessReason(error)??'verify'); }
          } else send({type:'error',message:'The question could not be answered.'});
          return reply;
        } finally {
          deadline?.removeEventListener('abort',deadlineDenied);
          if (!reply.raw.writableEnded && !reply.raw.destroyed) reply.raw.end();
        }
      }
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
      assert();
      const log = chatLogs.record(answer, Math.round(performance.now() - started), request.visitorId, logScope);
      return { id: log.id, ...answer, log: `/api/chat/${log.id}/log` };
    };
    return access ? access.run(request, parsed.owner, parsed.name, work) : work();
  });

  app.get<{ Params: { id: string } }>('/api/chat/:id/log', (request) => {
    const log = chatLogs.read(request.params.id, request.visitorId);
    if (!log) throw new AppError('not-found', 'Unknown answer');
    if (access) {
      const ref = parseRepositoryName(log.scope.repository);
      if (!ref) throw new AppError('not-found', 'Unknown answer');
      const scope = access.logScope(request, ref.owner, ref.name);
      if (!chatLogs.matchesAccess(log.id, request.visitorId, scope)) throw new AppError('not-found', 'Unknown answer');
    }
    return log;
  });
}
