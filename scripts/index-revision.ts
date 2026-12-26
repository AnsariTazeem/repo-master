// Indexes TypeScript sources of one commit into the local snapshot database.
// Extra arguments after the commit are the changed paths that define the scope; by default they come from Git.
import { loadConfig } from '../src/server/config/index.ts';
import { indexRevision } from '../src/server/indexing/index-revision.ts';
import { commitPattern } from '../src/server/git/run-git.ts';
import { localRepositoryPath } from '../src/server/merges/inventory.ts';
import { isRepositoryNamePair } from '../src/server/repositories/index.ts';
import { openStore } from '../src/server/store/store.ts';

try {
  const config = loadConfig();
  const [repository, commit, ...changedPaths] = process.argv.slice(2);
  const [owner, name, ...rest] = (repository ?? '').split('/');
  if (!owner || !name || !isRepositoryNamePair(owner,name) || rest.length || !commit || !commitPattern.test(commit)) {
    throw new Error('Usage: npm run index -- <owner/name> <full-commit-sha> [changed-path...]');
  }

  const store = openStore(config.databasePath);
  try {
    const bound=store.importIdentity(owner,name);
    if(bound?.blocked)throw new Error('Repository access changed.');
    const entry=bound && store.repositories().find(r=>r.artifactKey===bound.artifactKey);
    if(bound && !entry)throw new Error('Repository is unavailable.');
    const { snapshot, created } = await indexRevision({
      graph: store.graph,
      repositoryPath: localRepositoryPath(config.gitRoot, entry || { owner, name }),
      repository:entry ? entry.owner+'/'+entry.name : repository,
      commit,
      changedPaths: changedPaths.length ? changedPaths : undefined,
      budgets: config.index,
      prepareSources: true,
    });
    process.stdout.write(`${JSON.stringify({ created, ...snapshot }, null, 2)}\n`);
  } finally {
    store.close();
  }
} catch (error) {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
}
