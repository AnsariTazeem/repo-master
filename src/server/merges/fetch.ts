// Fetches only the commits pinned in a merge catalog (depth 1, with their blobs) into local bare
// repositories, so both the inventory and source reading work.
import { existsSync, mkdirSync } from 'node:fs';
import { type RepositoryRecord, repositoryId } from '../repositories/index.ts';
import { runGitSync } from '../git/index.ts';
import { localRepositoryPath } from './inventory.ts';

export const defaultFetchBase = 'https://github.com/';

// A directory or URL prefix that replaces https://github.com/ in each remote URL.
export function remoteUrl(repository: Pick<RepositoryRecord, 'owner' | 'name'>, base = defaultFetchBase) {
  const prefix = base.endsWith('/') ? base : `${base}/`;
  return `${prefix}${repositoryId(repository)}.git`;
}

export function fetchPinnedRevisions(
  catalog: RepositoryRecord[],
  gitRoot: string,
  options: { base?: string; log?: (line: string) => void; quiet?: boolean } = {},
) {
  for (const repository of catalog) {
    const path = localRepositoryPath(gitRoot, repository);
    const remote = remoteUrl(repository, options.base);
    const git = (...args: string[]) =>
      runGitSync(path, args, { network: { remote }, stdio: options.quiet ? 'ignore' : 'inherit', timeout: 180_000 });

    if (!existsSync(path)) {
      mkdirSync(path, { recursive: true });
      git('init', '--quiet', '--bare');
      git('remote', 'add', 'origin', remote);
    }

    const revisions = repository.merges.flatMap((merge) => [merge.before, merge.landed]);
    git('fetch', '--quiet', '--no-tags', '--depth=1', 'origin', ...revisions);
    options.log?.(`Fetched ${revisions.length} pinned revisions of ${repositoryId(repository)} into ${path}\n`);
  }
}
