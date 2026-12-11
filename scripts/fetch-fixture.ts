// Fetches only the commits pinned in the merge catalog (depth 1, with their blobs) for every
// catalog repository into local Git data, so both the inventory and source reading work.
// REPO_MASTER_FETCH_BASE optionally replaces https://github.com/ as the remote prefix.
import { fixtureCatalog, fixtureGitRoot } from '../tests/support/repository-fixtures.ts';
import { loadConfig } from '../src/server/config/index.ts';
import { fetchPinnedRevisions } from '../src/server/merges/fetch.ts';

const { fetchBase } = loadConfig();

try {
  fetchPinnedRevisions(fixtureCatalog, fixtureGitRoot, {
    base: fetchBase,
    log: (line) => process.stdout.write(line),
  });
} catch (error) {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
}
