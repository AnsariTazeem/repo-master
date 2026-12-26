import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { createApp } from './app.ts';
import { loadConfig } from './config/index.ts';
import { createGithubClient, createPublicGithubClient, tokenNotice } from './repositories/index.ts';
import { createEmbedWorker, createImportService, createQueueHooks, createImporter, createIndexWorker, createSummaryWorker, createViewWorker } from './jobs/index.ts';
import type { SieUsageEntry } from './sie/index.ts';
import { createSemanticService, dailyEmbedBudget, embedSettings } from './embeddings/index.ts';
import { createSummaryService } from './summary/index.ts';
import { createViewService, summaryJobWriter } from './views/index.ts';
import { isStoreBusy, openStore } from './store/index.ts';
import { emptyVisitorRetentionMs } from './visitors/index.ts';
import { defaultWorkspaceBudget } from './packages/index.ts';
import { createRepositoryProofChecker } from './jobs/index.ts';
import { enableRepositoryFences } from './access/index.ts';
import { enableStorageCapacity } from './capacity/index.ts';

const config = loadConfig();
const clientRoot = resolve(import.meta.dirname, '../client');
const { gitRoot } = config;
const store = openStore(config.databasePath, [], { verifiedRuntime: true });
const github = createGithubClient({ token: config.github.token });
const publicGithub = createPublicGithubClient();
const repositoryProof = createRepositoryProofChecker({ store, github: publicGithub });
enableRepositoryFences(config.gitRoot);
const disableStorageCapacity = enableStorageCapacity({ store, databasePath: config.databasePath, gitRoot: config.gitRoot });
const usage = {
  record: (entry: SieUsageEntry) => {
    store.sieUsage.record(entry);
    console.info(JSON.stringify({ event: 'sie-call', ...entry }));
  },
};
const summaries = createSummaryService({ store: store.summaries, usage: store.sieUsage, sie: { usage } });
// Embedding calls are summarised once per job by the embedding worker, so they are recorded without a line each.
const embedUsage = { record: (entry: SieUsageEntry) => store.sieUsage.record(entry) };
const semantic = createSemanticService({
  embeddings: store.embeddings,
  graph: store.graph,
  settings: embedSettings(config, embedUsage, dailyEmbedBudget(store, config.embeddings.dailyTokens)),
  chunkCap: config.embeddings.chunkCap,
});
const embedWorker =
  config.workers > 0 ? createEmbedWorker({ store, proof: repositoryProof, gitRoot, embed: semantic.embed, dailyTokens: config.embeddings.dailyTokens }) : undefined;
const indexWorker = config.workers > 0 ? createIndexWorker({ store, proof: repositoryProof, gitRoot, concurrency: config.workers, perVisitor: config.queue.indexJobsPerVisitor }) : undefined;
const importer = createImporter({
  store,
  github,
  publicGithub,
  proof: repositoryProof,
  gitRoot,
  mergeConcurrency: config.imports.mergeConcurrency,
  onIndexQueued: () => indexWorker?.pump(),
  concurrency: config.queue.concurrency,
  perVisitor: config.queue.importsPerVisitor,
  budget: { repositoryMs: config.queue.repositoryMs, mergeMs: config.queue.mergeMs },
});
const queue = createQueueHooks({ store, dailyEmbedTokens: config.embeddings.dailyTokens, onPrioritized: () => indexWorker?.pump() });
const summaryViews = createViewService({ gitRoot, graph: store.graph, cache: store.viewCache, summaries, awaitingIndex: () => undefined });
const summaryWorker =
  config.workers > 0
    ? createSummaryWorker({
        store,
        proof: repositoryProof,
        write: summaryJobWriter(store, summaryViews),
        exhausted: () => summaries.exhausted(),
        perRepositoryDaily: config.summaries.perRepositoryDaily,
      })
    : undefined;
const viewWorker =
  config.workers > 0
    ? createViewWorker({
        store,
        proof: repositoryProof,
        source: store,
        views: summaryViews,
      })
    : undefined;
const app = createApp({
  store,
  originSecret: config.originSecret,
  github,
  imports: createImportService({ store, github, publicGithub, importer, gitRoot, limits: config.imports, visibility: repositoryProof }),
  repositoryAccess: { store, checker: repositoryProof },
  clientRoot: existsSync(resolve(clientRoot, 'index.html')) ? clientRoot : undefined,
  gitRoot,
  mapNodeCap: config.tree.mapNodes,
  workspaceBudget: { ...defaultWorkspaceBudget, maxFiles: config.tree.maxFiles, timeMs: config.tree.timeMs },
  graph: store.graph,
  rerank: { usage },
  semantic: semantic.search,
  sieUsage: store.sieUsage,
  chat: { usage, budget: store.sieBudget, cache: store.sieCache },
  summaries,
  viewCache: store.viewCache,
  sieBudget: { inputTokens: config.sie.dailyInputTokens, outputTokens: config.sie.dailyOutputTokens },
  queue,
  backgroundIndexing: true,
  limits: config.limits,
  visitors: store,
});

const pruneVisitors = () => {
  try {
    store.pruneVisitors(Date.now(), emptyVisitorRetentionMs);
  } catch (error) {
    if (!isStoreBusy(error)) console.error('Could not prune inactive visitors.', error);
  }
};
pruneVisitors();
const pruning = setInterval(pruneVisitors, 24 * 60 * 60 * 1000);
pruning.unref();

app.addHook('onClose', async () => {
  clearInterval(pruning);
  importer.stop();
  indexWorker?.stop();
  embedWorker?.stop();
  viewWorker?.stop();
  summaryWorker?.stop();
  try {
    await Promise.all([importer.idle(), indexWorker?.idle(), embedWorker?.idle(), viewWorker?.idle(), summaryWorker?.idle()]);
  } finally {
    disableStorageCapacity();
    store.close();
  }
});

let closing: Promise<void> | undefined;
const close = () => closing ??= app.close().catch((error) => {
  console.error('Could not close the server cleanly.', error);
  process.exitCode = 1;
});

try {
  const address = await app.listen({ host: config.host, port: config.port });
  process.on('SIGINT', close);
  process.on('SIGTERM', close);
  importer.start(5_000);
  indexWorker?.start(2_000);
  embedWorker?.start(5_000);
  viewWorker?.start(5_000);
  summaryWorker?.start(5_000);
  process.stdout.write(`Repo Master listening at ${address}\n`);
  process.stdout.write(`${tokenNotice(!!github.status?.().authenticated)}\n`);
} catch (error) {
  console.error(error);
  process.exitCode = 1;
  await close();
}
