// Fetches only the commits pinned in a merge catalog (depth 1, with their blobs) into local bare
// repositories, so both the inventory and source reading work.
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync } from 'node:fs';
import { repositoryId, type RepositoryRecord } from './catalog.ts';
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
    const git = (...args: string[]) =>
      execFileSync('git', ['-C', path, ...args], { stdio: options.quiet ? 'ignore' : 'inherit' });

    if (!existsSync(path)) {
      mkdirSync(path, { recursive: true });
      git('init', '--quiet', '--bare');
      git('remote', 'add', 'origin', remoteUrl(repository, options.base));
    }

    const revisions = repository.merges.flatMap((merge) => [merge.before, merge.landed]);
    git('fetch', '--quiet', '--no-tags', '--depth=1', 'origin', ...revisions);
    options.log?.(`Fetched ${revisions.length} pinned revisions of ${repositoryId(repository)} into ${path}\n`);
  }
}
