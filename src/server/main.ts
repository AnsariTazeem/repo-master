import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { createApp } from './app.ts';
import { loadConfig } from './config/index.ts';
import { createGithubClient, tokenNotice } from './repositories/index.ts';
import { createImportService, createImporter, createIndexWorker } from './jobs/index.ts';
import type { SieUsageEntry } from './sie/index.ts';
import { createSemanticService, embedSettings } from './embeddings/index.ts';
import { createSummaryService } from './summary/index.ts';
import { isStoreBusy, openStore } from './store/index.ts';
import { emptyVisitorRetentionMs } from './visitors/index.ts';
import { defaultWorkspaceBudget } from './packages/index.ts';

const config = loadConfig();
const clientRoot = resolve(import.meta.dirname, '../client');
const { gitRoot } = config;
const store = openStore(config.databasePath);
const github = createGithubClient({ token: config.github.token });
const usage = {
  record: (entry: SieUsageEntry) => {
    store.sieUsage.record(entry);
    console.info(JSON.stringify({ event: 'sie-call', ...entry }));
  },
};
const summaries = createSummaryService({ store: store.summaries, usage: store.sieUsage, sie: { usage } });
const semantic = createSemanticService({
  embeddings: store.embeddings,
  graph: store.graph,
  settings: embedSettings(config, usage),
  chunkCap: config.embeddings.chunkCap,
});
const indexWorker = config.workers > 0 ? createIndexWorker({ store, gitRoot, concurrency: config.workers, perVisitor: config.queue.indexJobsPerVisitor, embed: semantic.embed }) : undefined;
const importer = createImporter({
  store,
  github,
  gitRoot,
  onIndexQueued: () => indexWorker?.pump(),
  concurrency: config.queue.concurrency,
  perVisitor: config.queue.importsPerVisitor,
  budget: { repositoryMs: config.queue.repositoryMs, mergeMs: config.queue.mergeMs },
});
const app = createApp({
  store,
  originSecret: config.originSecret,
  github,
  imports: createImportService({ store, github, importer, gitRoot, limits: config.imports }),
  clientRoot: existsSync(resolve(clientRoot, 'index.html')) ? clientRoot : undefined,
  gitRoot,
  mapNodeCap: config.tree.mapNodes,
  workspaceBudget: { ...defaultWorkspaceBudget, maxFiles: config.tree.maxFiles, timeMs: config.tree.timeMs },
  graph: store.graph,
  rerank: { usage },
  semantic: semantic.search,
  sieUsage: store.sieUsage,
  summaries,
  sieBudget: { inputTokens: config.sie.dailyInputTokens, outputTokens: config.sie.dailyOutputTokens },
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
  try {
    await Promise.all([importer.idle(), indexWorker?.idle()]);
  } finally {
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
  process.stdout.write(`Repo Master listening at ${address}\n`);
  process.stdout.write(`${tokenNotice(!!github.status?.().authenticated)}\n`);
} catch (error) {
  console.error(error);
  process.exitCode = 1;
  await close();
}
