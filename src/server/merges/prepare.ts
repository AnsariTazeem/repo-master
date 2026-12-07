// Prepares the demo data: pinned revisions in local Git data and one indexed snapshot per landed merge.
// Running it again changes nothing once the data is in place.
import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { indexRevision } from '../graph/index-revision.ts';
import type { GraphStore } from '../graph/graph-store.ts';
import { repositoryId, type RepositoryRecord } from './catalog.ts';
import { localRepositoryPath } from './inventory.ts';

export interface PrepareOptions {
  catalog: RepositoryRecord[];
  gitRoot: string;
  graph: GraphStore;
  /** Fetches the pinned revisions of the given repositories. Called only when some are missing. */
  fetch: (missing: RepositoryRecord[]) => void;
  /** Tells whether a commit is present in the local repository. */
  hasRevision?: (repositoryPath: string, commit: string) => boolean;
  log?: (line: string) => void;
}

export interface PrepareSummary {
  fetchedRepositories: string[];
  indexed: number;
  alreadyIndexed: number;
}

export function hasRevision(repositoryPath: string, commit: string) {
  if (!existsSync(repositoryPath)) return false;
  try {
    execFileSync('git', ['-C', repositoryPath, 'cat-file', '-e', `${commit}^{commit}`], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
}

export async function prepareDemo(options: PrepareOptions): Promise<PrepareSummary> {
  const { catalog, gitRoot, graph, log } = options;
  const present = options.hasRevision ?? hasRevision;

  const missing = catalog.filter((repository) => {
    const path = localRepositoryPath(gitRoot, repository);
    return repository.merges.some((merge) => !present(path, merge.before) || !present(path, merge.landed));
  });
  if (missing.length) options.fetch(missing);
  else log?.('Pinned revisions are already present.\n');

  let indexed = 0;
  let alreadyIndexed = 0;
  for (const repository of catalog) {
    for (const merge of repository.merges) {
      const { created } = await indexRevision({
        graph,
        repositoryPath: localRepositoryPath(gitRoot, repository),
        repository: repositoryId(repository),
        commit: merge.landed,
      });
      if (created) indexed += 1;
      else alreadyIndexed += 1;
      log?.(`${created ? 'Indexed' : 'Already indexed'} ${repositoryId(repository)}#${merge.number}\n`);
    }
  }
  return { fetchedRepositories: missing.map(repositoryId), indexed, alreadyIndexed };
}
