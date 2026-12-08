// Runs the merge indexing worker as its own process, next to a server started with REPO_MASTER_WORKERS=0.
import { loadConfig } from './config/index.ts';
import { createIndexWorker } from './merges/index-worker.ts';
import { openStore } from './store/store.ts';

const config = loadConfig();
const store = openStore(config.databasePath);
const worker = createIndexWorker({ store, gitRoot: config.gitRoot, concurrency: Math.max(1, config.workers) });

const shutdown = async () => {
  worker.stop();
  await worker.idle();
  store.close();
  process.exit(0);
};
process.once('SIGINT', shutdown);
process.once('SIGTERM', shutdown);

worker.start(2_000);
// A timer that is not unref'd keeps the process alive between polls.
setInterval(() => undefined, 60_000);
process.stdout.write('Repo Master index worker started\n');
