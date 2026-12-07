// Indexes TypeScript sources of one commit into the local snapshot database.
// Extra arguments after the commit are the changed paths that define the scope; by default they come from Git.
import { resolve } from 'node:path';
import { indexRevision } from '../src/server/graph/index-revision.ts';
import { commitPattern } from '../src/server/git/run-git.ts';
import { localRepositoryPath } from '../src/server/merges/inventory.ts';
import { defaultDatabasePath, openStore } from '../src/server/store/store.ts';

try {
  const [repository, commit, ...changedPaths] = process.argv.slice(2);
  const [owner, name, ...rest] = (repository ?? '').split('/');
  if (!owner || !name || rest.length || !commit || !commitPattern.test(commit)) {
    throw new Error('Usage: npm run index -- <owner/name> <full-commit-sha> [changed-path...]');
  }

  const store = openStore(resolve(process.env.REPO_MASTER_DATA ?? defaultDatabasePath));
  try {
    const budget = process.env.REPO_MASTER_INDEX_BUDGET;
    const { snapshot, created } = await indexRevision({
      graph: store.graph,
      repositoryPath: localRepositoryPath(resolve(process.env.REPO_MASTER_GIT_ROOT ?? '.cache/git'), { owner, name }),
      repository,
      commit,
      changedPaths: changedPaths.length ? changedPaths : undefined,
      fileBudget: budget ? Number(budget) : undefined,
    });
    process.stdout.write(`${JSON.stringify({ created, ...snapshot }, null, 2)}\n`);
  } finally {
    store.close();
  }
} catch (error) {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
}
