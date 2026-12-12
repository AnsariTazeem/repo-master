// Runs the merge indexing worker as its own process, next to a server started with REPO_MASTER_WORKERS=0.
import { loadConfig } from './config/index.ts';
import type { SieUsageEntry } from './sie/index.ts';
import { createIndexWorker } from './jobs/index.ts';
import { createSemanticService, embedSettings } from './embeddings/index.ts';
import { openStore } from './store/index.ts';

const config = loadConfig();
const store = openStore(config.databasePath, []);
const usage = {
  record: (entry: SieUsageEntry) => {
    store.sieUsage.record(entry);
    console.info(JSON.stringify({ event: 'sie-call', ...entry }));
  },
};
const semantic = createSemanticService({
  embeddings: store.embeddings,
  graph: store.graph,
  settings: embedSettings(config, usage),
  chunkCap: config.embeddings.chunkCap,
});
const worker = createIndexWorker({ store, gitRoot: config.gitRoot, concurrency: Math.max(1, config.workers), perVisitor: config.queue.indexJobsPerVisitor, embed: semantic.embed });

// A timer that is not unref'd keeps the process alive between polls.
const keepAlive = setInterval(() => undefined, 60_000);
let closing: Promise<void> | undefined;
const shutdown = () => closing ??= (async () => {
  clearInterval(keepAlive);
  worker.stop();
  await worker.idle();
  store.close();
})().catch((error) => {
  console.error('Could not close the indexing worker cleanly.', error);
  process.exitCode = 1;
});
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);

worker.start(2_000);
process.stdout.write('Repo Master index worker started\n');
