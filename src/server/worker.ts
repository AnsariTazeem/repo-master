// Runs the merge indexing worker as its own process, next to a server started with REPO_MASTER_WORKERS=0.
import { resolve } from 'node:path';
import { createIndexWorker, workerCount } from './merges/index-worker.ts';
import { defaultDatabasePath, openStore } from './store/store.ts';

const store = openStore(resolve(process.env.REPO_MASTER_DATA ?? defaultDatabasePath));
const gitRoot = resolve(process.env.REPO_MASTER_GIT_ROOT ?? '.cache/git');
const worker = createIndexWorker({ store, gitRoot, concurrency: Math.max(1, workerCount(process.env.REPO_MASTER_WORKERS)) });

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
