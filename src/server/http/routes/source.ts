import type { FastifyInstance, FastifyRequest } from 'fastify';
import { AppError, type ErrorCode } from '../../errors.ts';
import { commitPattern, isTreePath, maxSourceLines, parseRange, readSourceRange, readTreeLevel } from '../../git/index.ts';
import { isUsable, localGitPath, prepareMergeBlobs } from '../../merges/index.ts';
import { repositoryId } from '../../repositories/index.ts';
import type { RepositoryParams, RouteContext } from '../context.ts';
import { assertCataloguedRevision } from './catalogued-revision.ts';

const sourceErrors: Record<'invalid' | 'not-found' | 'binary' | 'too-large', ErrorCode> = {
  invalid: 'invalid',
  'not-found': 'not-found',
  binary: 'unprocessable',
  'too-large': 'too-large',
};

export function registerSourceRoutes(app: FastifyInstance, { find, findRevision, gitRoot, access }: RouteContext) {
  /** The local Git data of a known repository, or the error that explains why there is none. */
  const localRepository = (request: FastifyRequest<{ Params: RepositoryParams }>) => {
    const { owner, name } = request.params;
    const repository = find(request, owner, name);
    if (!repository) throw new AppError('not-found', 'Unknown repository');
    return { repository, repositoryPath: () => localGitPath(gitRoot, repository) ?? unavailable(repositoryId(repository)) };
  };
  const unavailable = (id: string): never => {
    throw new AppError('unavailable', `No local Git data is available for ${id}.`);
  };

  app.get<{ Params: RepositoryParams; Querystring: { revision?: string; path?: string; start?: string; end?: string } }>(
    '/api/repositories/:owner/:name/source',
    async (request) => {
      const { repository, repositoryPath } = localRepository(request);
      const { revision, path, start, end } = request.query;
      if (typeof revision !== 'string' || typeof path !== 'string' || !isTreePath(path)) {
        throw new AppError('invalid', 'A revision and a path inside the tree are required');
      }
      const range = parseRange(start, end);
      if (!range) throw new AppError('invalid', `Give start and end lines, at most ${maxSourceLines} lines apart`);
      if (access) assertCataloguedRevision(repository, revision);
      const gitPath = repositoryPath();

      // Lines of a merge's revisions come from the files that merge fetched; nothing else is fetched here.
      const owner = repository.merges.find((merge) => isUsable(merge) && (merge.landed === revision || merge.before === revision));
      if (owner) await prepareMergeBlobs(gitPath, owner).catch(() => undefined);
      const result = await readSourceRange(gitPath, revision, path, range.start, range.end);
      if (result.state !== 'ok') throw new AppError(sourceErrors[result.state], result.error);
      return { repository: repositoryId(repository), revision, path, start: range.start, totalLines: result.totalLines, lines: result.lines };
    },
  );

  app.get<{ Params: RepositoryParams; Querystring: { revision?: string; path?: string; offset?: string; limit?: string } }>('/api/repositories/:owner/:name/tree', async (request) => {
    const { revision, path = '', offset, limit } = request.query;
    // Production checks the exact captured member and the requested catalogue
    // pin without hydrating every repository's comparison and index history.
    // Never fall back to a full catalogue when a scoped lookup denies access.
    const scopedRead=access?findRevision:undefined;
    const selected=scopedRead?.(request,request.params.owner,request.params.name,typeof revision==='string'?revision:undefined);
    const legacy=scopedRead?undefined:localRepository(request);
    const repository=selected?.repository??legacy?.repository;
    if(!repository)throw new AppError('not-found','Unknown repository');
    if (typeof revision !== 'string' || typeof path !== 'string' || (path !== '' && !isTreePath(path))) {
      throw new AppError('invalid', 'A revision and a directory path inside the tree are required');
    }
    if(access){
      if(legacy)assertCataloguedRevision(legacy.repository,revision);
      else {
        if(!commitPattern.test(revision))throw new AppError('invalid','The revision must be a full lowercase commit ID');
        if(!selected?.catalogued||selected.revision!==revision)throw new AppError('not-found','Unknown revision');
      }
    }
    const gitPath=legacy?legacy.repositoryPath():localGitPath(gitRoot,repository)??unavailable(repositoryId(repository));
    const result = await readTreeLevel(gitPath, revision, path, {
      ...(offset === undefined ? {} : { offset: /^\d{1,9}$/.test(offset) ? Number(offset) : -1 }),
      ...(limit === undefined ? {} : { limit: /^\d{1,9}$/.test(limit) ? Number(limit) : 0 }),
    });
    if (result.state !== 'ok') throw new AppError(result.state, result.error);
    return { repository: repositoryId(repository), ...result.tree };
  });
}
