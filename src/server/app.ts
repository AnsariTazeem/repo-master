import fastifyStatic from '@fastify/static';
import fastify from 'fastify';
import { defaultCatalog, repositoryId, type RepositoryRecord } from './merges/catalog.ts';
import { readMergeInventory } from './merges/inventory.ts';

export interface AppOptions {
  clientRoot?: string;
  /** Directory holding read-only local Git data; missing data is reported as unavailable. */
  gitRoot?: string;
  catalog?: RepositoryRecord[];
}

interface RepositoryParams {
  owner: string;
  name: string;
}

export function createApp({ clientRoot, gitRoot, catalog = defaultCatalog }: AppOptions = {}) {
  const app = fastify();
  const findRepository = ({ owner, name }: RepositoryParams) =>
    catalog.find((repository) => repository.owner === owner && repository.name === name);

  app.get('/api/health', () => ({ status: 'ok' }));

  app.get('/api/repositories', () => ({
    repositories: catalog.map((repository) => ({
      id: repositoryId(repository),
      owner: repository.owner,
      name: repository.name,
      defaultBranch: repository.defaultBranch,
    })),
  }));

  app.get<{ Params: RepositoryParams }>('/api/repositories/:owner/:name/merges', (request, reply) => {
    const repository = findRepository(request.params);
    if (!repository) return reply.code(404).send({ error: 'Unknown repository' });

    return {
      repository: repositoryId(repository),
      defaultBranch: repository.defaultBranch,
      merges: repository.merges,
    };
  });

  app.get<{ Params: RepositoryParams & { number: string } }>(
    '/api/repositories/:owner/:name/merges/:number/inventory',
    async (request, reply) => {
      const repository = findRepository(request.params);
      const merge = /^[1-9]\d*$/.test(request.params.number)
        ? repository?.merges.find((candidate) => candidate.number === Number(request.params.number))
        : undefined;
      if (!repository || !merge) return reply.code(404).send({ error: 'Unknown merged pull request' });

      return readMergeInventory(gitRoot, repository, merge);
    },
  );

  if (clientRoot) app.register(fastifyStatic, { root: clientRoot });

  return app;
}
