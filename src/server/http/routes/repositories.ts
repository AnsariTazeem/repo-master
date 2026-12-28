import type { FastifyInstance } from 'fastify';
import { defaultDailyInputTokens, defaultDailyOutputTokens, loadConfig } from '../../config/index.ts';
import { AppError } from '../../errors.ts';
import { type PageQuery, isPaged, pageMerges } from '../../merges/index.ts';
import { listRepositories, parseRepositoryUrl, repositoryId } from '../../repositories/index.ts';
import type { RepositoryParams, RouteContext } from '../context.ts';
import type { RepositorySummaryRecord } from '../../repositories/index.ts';

const describe = (repository: RepositorySummaryRecord) => ({
  id: repositoryId(repository),
  owner: repository.owner,
  name: repository.name,
  defaultBranch: repository.defaultBranch,
  status: !repository.status || repository.status === 'active' ? 'ready' : repository.status,
  ...(repository.failureReason ? { failureReason: repository.failureReason } : {}),
  ...(repository.headRevision ? { headRevision: repository.headRevision } : {}),
  ...(repository.status === 'browsable' && repository.mergeProgress ? { mergeProgress: repository.mergeProgress } : {}),
});

/** Today's generation tokens and what is left of the site-wide daily budget. */
function chatTokens(budget: NonNullable<RouteContext['chat']>['budget'] & object, limits: { dailyInputTokens: number; dailyOutputTokens: number }) {
  const used = budget.today();
  const left = budget.remaining(limits);
  return { inputToday: used.input, outputToday: used.output, inputRemaining: left.input, outputRemaining: left.output, resetsAt: new Date(Math.floor(Date.now() / 86_400_000 + 1) * 86_400_000).toISOString() };
}

export function registerRepositoryRoutes(app: FastifyInstance, { source, github, imports, limiter, find, visitors, sieUsage, sieBudget, chat, queue, metrics, views, access }: RouteContext) {
  const summarize = (repository: RepositorySummaryRecord) => {
    const summary = describe(repository);
    const position = summary.status === 'queued' ? source.queuePosition?.(repository.owner, repository.name, Date.now()) : undefined;
    return position ? { ...summary, queuePosition: position } : summary;
  };
  app.get('/api/health', () => {
    const { authenticated, remaining, resetAt } = github?.status?.() ?? { authenticated: false, remaining: null, resetAt: null };
    const today = sieUsage?.usageToday?.() ?? { credits: sieUsage?.creditsToday() ?? 0, inputTokens: 0, outputTokens: 0 };
    const { sie } = loadConfig();
    const budgetLimits = { dailyInputTokens: sie.dailyInputTokens, dailyOutputTokens: sie.dailyOutputTokens };
    const budget = sieBudget ?? { inputTokens: defaultDailyInputTokens, outputTokens: defaultDailyOutputTokens };
    return {
      status: 'ok',
      github: { authenticated, remaining, resetAt: resetAt === null ? null : new Date(resetAt * 1000).toISOString() },
      sie: {
        creditsToday: today.credits,
        inputTokensToday: today.inputTokens,
        outputTokensToday: today.outputTokens,
        remaining: {
          inputTokens: Math.max(0, budget.inputTokens - today.inputTokens),
          outputTokens: Math.max(0, budget.outputTokens - today.outputTokens),
        },
        ...(chat?.budget ? { tokens: chatTokens(chat.budget, chat.limits ?? budgetLimits) } : {}),
      },
      ...(queue ? queue.health() : {}),
      routes: metrics.report(),
      cache: { mergeViews: views.stats() },
    };
  });

  app.get('/api/repositories', (request) => {
    if (access) {
      const {visible,intents,scope} = access.list(request);
      // Empty/expired strict collections need no catalogue hydration. A persistent
      // store projects only the originally verified members; the unscoped legacy
      // in-memory adapter remains available for existing callers/tests.
      const repositories = scope?.members.length
        ? source.repositorySummaries ? source.repositorySummaries(scope) : listRepositories(source)
        : [];
      return {
        repositories: repositories.filter(repository => visible.has(repositoryId(repository)) && access.matchesArtifact(request,repository)).map(repository => ({...summarize(repository),...visible.get(repositoryId(repository))})),
        savedAddresses: intents,
      };
    }
    const members = visitors ? (request.visitorId ? visitors.members(request.visitorId) : new Set<string>()) : undefined;
    return { repositories: listRepositories(source).filter((repository) => !members || members.has(repositoryId(repository))).map(summarize) };
  });

  if (access) app.post<{ Params: RepositoryParams }>('/api/repositories/:owner/:name/access', { preHandler: limiter.guard('import') }, async (request) => {
    await access.verify(request, request.params.owner, request.params.name);
    return { state: 'verified' };
  });

  app.delete<{ Params: RepositoryParams }>('/api/repositories/:owner/:name', (request) => {
    const { owner, name } = request.params;
    if (!visitors || !request.visitorId) throw new AppError('not-implemented', 'Collections are not enabled.');
    const removed=visitors.remove(request.visitorId, owner, name);
    access?.forget(request,owner,name);
    if (!removed) throw new AppError('not-found', 'Unknown repository');
    return { removed: `${owner}/${name}` };
  });

  type Intake = { url?: unknown; branch?: unknown; pullNumber?: unknown; reimport?: unknown } | null;
  app.post<{ Body: Intake }>('/api/repositories', { preHandler: async (request, reply) => {
    const body = request.body;
    if (!access && visitors && request.visitorId && body && typeof body === 'object' && body.branch === undefined
        && typeof body.pullNumber === 'number' && Number.isSafeInteger(body.pullNumber) && body.pullNumber > 0) {
      const { owner, name } = parseRepositoryUrl(body.url);
      const repository = find(request, owner, name);
      const target = repository?.merges.find((m) => m.number === body.pullNumber);
      const usable = target && (!target.status || target.status === 'ready' || target.status === 'partial');
      if (repository && !repository.artifactKey && target && (usable || source.hasRequestedImport?.(owner, name, target.number))) {
        // Legacy bookmarks keep their read-only shortcut. Bound workspaces renew proof on explicit reopen.
        return reply.code(202).send({ repository: { ...summarize(repository), branch: repository.branch ?? repository.defaultBranch } });
      }
    }
    return limiter.guard('import')(request, reply);
  } }, async (request, reply) => {
    if (!imports) throw new AppError('not-implemented', 'Importing repositories is not enabled.');
    const body = request.body && typeof request.body === 'object' ? request.body : {};
    const {verifiedAccess, ...repository} = await imports.submit(body, request.visitorId);
    if (!access) return reply.code(202).send({repository});
    const metadata = repository.accessState ? undefined : access.importMetadata(request,repository.owner,repository.name,verifiedAccess);
    if (!metadata) {
      return reply.code(202).send({repository:{
        id:repository.id,owner:repository.owner,name:repository.name,
        defaultBranch:'',branch:'',status:'queued',accessState:repository.accessState ?? 'needs-verification'
      }});
    }
    return reply.code(202).send({repository:{...repository,...metadata}});
  });

  app.get<{ Params: RepositoryParams; Querystring: PageQuery }>('/api/repositories/:owner/:name/merges', (request) => {
    const repository = find(request, request.params.owner, request.params.name);
    if (!repository) throw new AppError('not-found', 'Unknown repository');

    // Without paging parameters the whole list is returned, oldest number first.
    const paged = isPaged(request.query);
    const page = paged ? pageMerges(repository.merges, request.query) : { merges: repository.merges, nextCursor: null };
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
    if (!imports) throw new AppError('not-implemented', 'Importing repositories is not enabled');
    const repository = find(request, request.params.owner, request.params.name);
    if (!repository) throw new AppError('not-found', 'Unknown repository');
    return reply.code(202).send({ repository: imports.loadOlder(repository.owner, repository.name) });
  });
}
