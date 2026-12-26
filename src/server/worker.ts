// Runs the merge indexing worker as its own process, next to a server started with REPO_MASTER_WORKERS=0.
import { loadConfig } from './config/index.ts';
import type { SieUsageEntry } from './sie/index.ts';
import { createEmbedWorker, createIndexWorker, createSummaryWorker, createViewWorker } from './jobs/index.ts';
import { createSemanticService, dailyEmbedBudget, embedSettings } from './embeddings/index.ts';
import { createSummaryService } from './summary/index.ts';
import { createViewService, summaryJobWriter } from './views/index.ts';
import { openStore } from './store/index.ts';
import { createPublicGithubClient } from './repositories/index.ts';
import { createRepositoryProofChecker } from './jobs/index.ts';
import { enableRepositoryFences } from './access/index.ts';
import { enableStorageCapacity } from './capacity/index.ts';

const config = loadConfig();
const store = openStore(config.databasePath, [], { verifiedRuntime: true });
const repositoryProof = createRepositoryProofChecker({ store, github: createPublicGithubClient() });
enableRepositoryFences(config.gitRoot);
const disableStorageCapacity = enableStorageCapacity({ store, databasePath: config.databasePath, gitRoot: config.gitRoot });
const usage = { record: (entry: SieUsageEntry) => store.sieUsage.record(entry) };
const semantic = createSemanticService({
  embeddings: store.embeddings,
  graph: store.graph,
  settings: embedSettings(config, usage, dailyEmbedBudget(store, config.embeddings.dailyTokens)),
  chunkCap: config.embeddings.chunkCap,
});
const embedWorker = createEmbedWorker({ store, proof: repositoryProof, gitRoot: config.gitRoot, embed: semantic.embed, dailyTokens: config.embeddings.dailyTokens });
const worker = createIndexWorker({ store, proof: repositoryProof, gitRoot: config.gitRoot, concurrency: Math.max(1, config.workers), perVisitor: config.queue.indexJobsPerVisitor });
const summaries = createSummaryService({ store: store.summaries, usage: store.sieUsage, sie: { usage } });
const summaryViews = createViewService({ gitRoot: config.gitRoot, graph: store.graph, cache: store.viewCache, summaries, awaitingIndex: () => undefined });
const viewWorker = createViewWorker({ store, proof: repositoryProof, source: store, views: summaryViews });
const summaryWorker = createSummaryWorker({
  store,
  proof: repositoryProof,
  write: summaryJobWriter(store, summaryViews),
  exhausted: () => summaries.exhausted(),
  perRepositoryDaily: config.summaries.perRepositoryDaily,
});

// A timer that is not unref'd keeps the process alive between polls.
const keepAlive = setInterval(() => undefined, 60_000);
let closing: Promise<void> | undefined;
const shutdown = () => closing ??= (async () => {
  clearInterval(keepAlive);
  worker.stop();
  embedWorker.stop();
  viewWorker.stop();
  summaryWorker.stop();
  await Promise.all([worker.idle(), embedWorker.idle(), viewWorker.idle(), summaryWorker.idle()]);
  disableStorageCapacity();
  store.close();
})().catch((error) => {
  console.error('Could not close the indexing worker cleanly.', error);
  process.exitCode = 1;
});
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);

worker.start(2_000);
embedWorker.start(5_000);
viewWorker.start(5_000);
summaryWorker.start(5_000);
process.stdout.write('Repo Master index worker started\n');
