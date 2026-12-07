// Fetches only the commits pinned in the merge catalog (depth 1, with their blobs) for every
// catalog repository into local Git data, so both the inventory and source reading work.
// REPO_MASTER_FETCH_BASE optionally replaces https://github.com/ as the remote prefix.
import { resolve } from 'node:path';
import { defaultCatalog } from '../src/server/merges/catalog.ts';
import { fetchPinnedRevisions } from '../src/server/merges/fetch.ts';

const gitRoot = resolve(process.env.REPO_MASTER_GIT_ROOT ?? '.cache/git');

try {
  fetchPinnedRevisions(defaultCatalog, gitRoot, {
    base: process.env.REPO_MASTER_FETCH_BASE || undefined,
    log: (line) => process.stdout.write(line),
  });
} catch (error) {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
}
