// Fetches the pinned revisions and indexes the reference merges. Safe to run again.
import { loadConfig } from '../src/server/config/index.ts';
import { defaultCatalog } from '../src/server/repositories/catalog.ts';
import { fetchPinnedRevisions } from '../src/server/merges/fetch.ts';
import { prepareExamples } from '../src/server/merges/prepare.ts';
import { openStore } from '../src/server/store/store.ts';

const { gitRoot, databasePath, fetchBase } = loadConfig();
const log = (line: string) => process.stdout.write(line);

try {
  const store = openStore(databasePath);
  try {
    const summary = await prepareExamples({
      catalog: defaultCatalog,
      gitRoot,
      graph: store.graph,
      fetch: (missing) => fetchPinnedRevisions(missing, gitRoot, { base: fetchBase, log }),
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
