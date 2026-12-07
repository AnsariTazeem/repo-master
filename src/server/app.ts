import fastifyStatic from '@fastify/static';
import fastify from 'fastify';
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
import { readMergeInventory } from './merges/inventory.ts';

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
}

interface RepositoryParams {
  owner: string;
  name: string;
}

export function createApp({ clientRoot, gitRoot, catalog = defaultCatalog, store, imports }: AppOptions = {}) {
  const app = fastify();
  const source: CatalogSource = store ?? { repositories: () => catalog };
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

  if (clientRoot) app.register(fastifyStatic, { root: clientRoot });

  return app;
}
