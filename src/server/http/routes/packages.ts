import type { FastifyInstance, FastifyRequest } from 'fastify';
import { AppError } from '../../errors.ts';
import { commitPattern, inspectLandedChanges, isTreePath, streamTreePaths } from '../../git/index.ts';
import { isUsable, localGitPath } from '../../merges/index.ts';
import { buildPackageMap, changedPackages, defaultNodeCap, defaultWorkspaceBudget, dependentPackages, loadWorkspace } from '../../packages/index.ts';
import { repositoryId } from '../../repositories/index.ts';
import type { RepositoryParams, RouteContext } from '../context.ts';
import { assertCataloguedRevision } from './catalogued-revision.ts';

/** Registers the package-level map and the on-demand listing of one package's files. */
export function registerPackageRoutes(app: FastifyInstance, { find, findRevision, gitRoot, access, mapNodeCap = defaultNodeCap, workspaceBudget = defaultWorkspaceBudget }: RouteContext) {
  const revisionOf = (value: unknown) => {
    if (typeof value !== 'string' || !commitPattern.test(value)) throw new AppError('invalid', 'The revision must be a full lowercase commit ID');
    return value;
  };
  const repositoryPath = (request: FastifyRequest<{ Params: RepositoryParams }>, value: unknown) => {
    const repository = find(request, request.params.owner, request.params.name);
    if (!repository) throw new AppError('not-found', 'Unknown repository');
    // Strict reads refuse unlisted pins even when storage is absent or warm.
    const revision = access ? revisionOf(value) : undefined;
    if (revision !== undefined) assertCataloguedRevision(repository, revision);
    const path = localGitPath(gitRoot, repository);
    if (!path) throw new AppError('unavailable', `No local Git data is available for ${repositoryId(repository)}.`);
    return { repository, path, revision: revision ?? revisionOf(value) };
  };

  const fileRepositoryPath = (request: FastifyRequest<{ Params: RepositoryParams }>, value: unknown) => {
    const scopedRead = access ? findRevision : undefined;
    if (!scopedRead) return repositoryPath(request, value);
    const selected = scopedRead(request, request.params.owner, request.params.name, typeof value === 'string' ? value : undefined);
    if (!selected) throw new AppError('not-found', 'Unknown repository');
    const revision = revisionOf(value);
    if (!selected.catalogued || selected.revision !== revision) throw new AppError('not-found', 'Unknown revision');
    const repository = selected.repository;
    const path = localGitPath(gitRoot, repository);
    if (!path) throw new AppError('unavailable', `No local Git data is available for ${repositoryId(repository)}.`);
    return { repository, path, revision };
  };

  app.get<{ Params: RepositoryParams; Querystring: { revision?: string; merge?: string } }>('/api/repositories/:owner/:name/map', async (request) => {
    const { repository, path, revision } = repositoryPath(request, request.query.revision);
    let changedPaths: string[] = [];
    if (request.query.merge !== undefined) {
      const merge = repository.merges.find((candidate) => String(candidate.number) === request.query.merge);
      if (!merge || !isUsable(merge)) throw new AppError('not-found', 'Unknown merged pull request');
      // An older PR may legitimately be shown on the current branch map.
      // Its exact comparison must still succeed: an unreadable comparison
      // is not proof of zero changed files.
      try {
        changedPaths = (await inspectLandedChanges(path, merge.before, merge.landed)).files.map((file) => file.path);
      } catch {
        throw new AppError('unavailable', 'The pinned revisions could not be read from the local Git data.');
      }
    }
    const workspace = await loadWorkspace(path, revision, workspaceBudget).catch(() => {
      throw new AppError('not-found', 'The revision could not be read from the local Git data');
    });
    const changed = changedPackages(workspace, changedPaths);
    const dependents = dependentPackages(workspace, [...changed.keys()]);
    return { repository: repositoryId(repository), ...buildPackageMap(workspace, { cap: mapNodeCap, changedPaths, dependents }) };
  });

  app.get<{ Params: RepositoryParams; Querystring: { revision?: string; package?: string; offset?: string; limit?: string } }>(
    '/api/repositories/:owner/:name/map/files',
    async (request) => {
      const { repository, path, revision } = fileRepositoryPath(request, request.query.revision);
      const directory = request.query.package;
      if (typeof directory !== 'string' || !isTreePath(directory)) throw new AppError('invalid', 'A package directory inside the tree is required');
      const offset = request.query.offset === undefined ? 0 : Number(request.query.offset);
      const limit = request.query.limit === undefined ? mapNodeCap : Number(request.query.limit);
      if (!Number.isInteger(offset) || offset < 0 || !Number.isInteger(limit) || limit < 1 || limit > mapNodeCap) {
        throw new AppError('invalid', `Offset must be a whole number and limit a whole number from 1 to ${mapNodeCap}`);
      }
      const page = await streamTreePaths(path, revision, { directory, skip: offset, limit: limit + 1, timeoutMs: workspaceBudget.timeMs }).catch(() => {
        throw new AppError('not-found', 'The package could not be read from the local Git data');
      });
      // A lookahead path proves another page even if listing stops immediately after it.
      // Otherwise only a successful end of the Git stream can prove the terminal page.
      if (page.stoppedBy && page.paths.length <= limit)
        throw new AppError('unavailable', 'The package file listing did not finish. Try again.');
      const files = page.paths.slice(0, limit);
      return {
        repository: repositoryId(repository),
        revision,
        package: directory,
        files,
        offset,
        nextOffset: page.paths.length > limit ? offset + limit : null,
      };
    },
  );
}
