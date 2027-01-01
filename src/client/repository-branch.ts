import type { RepositorySummary } from './api.ts';

/** Keep the fetched branch identity separate from upstream default metadata, including older records. */
export function repositoryBranchDisplay(repository: Pick<RepositorySummary, 'branch' | 'defaultBranch'>) {
  if (repository.branch) return { label: repository.branch, description: 'Tracked branch: ' + repository.branch };
  if (repository.defaultBranch) return {
    label: 'Default: ' + repository.defaultBranch,
    description: 'Default branch: ' + repository.defaultBranch + '; tracked branch not recorded',
  };
  return { label: 'Tracked branch not recorded', description: 'Tracked branch not recorded' };
}
