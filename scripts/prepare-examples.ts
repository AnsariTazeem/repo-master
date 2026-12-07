// Fetches the pinned revisions and indexes the reference merges. Safe to run again.
import { resolve } from 'node:path';
import { defaultCatalog } from '../src/server/merges/catalog.ts';
import { fetchPinnedRevisions } from '../src/server/merges/fetch.ts';
import { prepareExamples } from '../src/server/merges/prepare.ts';
import { defaultDatabasePath, openStore } from '../src/server/store/store.ts';

const gitRoot = resolve(process.env.REPO_MASTER_GIT_ROOT ?? '.cache/git');
const log = (line: string) => process.stdout.write(line);

try {
  const store = openStore(resolve(process.env.REPO_MASTER_DATA ?? defaultDatabasePath));
  try {
    const summary = await prepareExamples({
      catalog: defaultCatalog,
      gitRoot,
      graph: store.graph,
      fetch: (missing) => fetchPinnedRevisions(missing, gitRoot, { base: process.env.REPO_MASTER_FETCH_BASE || undefined, log }),
      log,
    });
    log(`Reference merges ready: ${summary.indexed} indexed now, ${summary.alreadyIndexed} already indexed.\n`);
  } finally {
    store.close();
  }
} catch (error) {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
}
