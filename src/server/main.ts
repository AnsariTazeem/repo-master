import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { createApp } from './app.ts';
import { loadConfig } from './config/index.ts';
import { createGithubClient, tokenNotice } from './repositories/index.ts';
import { createImportService, createImporter, createIndexWorker } from './jobs/index.ts';
import type { SieUsageEntry } from './sie/index.ts';
import { createSemanticService, embedSettings } from './embeddings/index.ts';
import { createSummaryService } from './summary/index.ts';
import { openStore } from './store/index.ts';
import { emptyVisitorRetentionMs } from './visitors/index.ts';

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
const indexWorker = config.workers > 0 ? createIndexWorker({ store, gitRoot, concurrency: config.workers, embed: semantic.embed }) : undefined;
const importer = createImporter({ store, github, gitRoot, onIndexQueued: () => indexWorker?.pump() });
const app = createApp({
  store,
  github,
  imports: createImportService({ store, github, importer, gitRoot, limits: config.imports }),
  clientRoot: existsSync(resolve(clientRoot, 'index.html')) ? clientRoot : undefined,
  gitRoot,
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

const pruneVisitors = () => store.pruneVisitors(Date.now(), emptyVisitorRetentionMs);
pruneVisitors();
const pruning = setInterval(pruneVisitors, 24 * 60 * 60 * 1000);
pruning.unref();

app.addHook('onClose', async () => {
  clearInterval(pruning);
  importer.stop();
  indexWorker?.stop();
  await importer.idle();
  await indexWorker?.idle();
  store.close();
});

try {
  const address = await app.listen({ host: config.host, port: config.port });
  importer.start(5_000);
  indexWorker?.start(2_000);
  process.stdout.write(`Repo Master listening at ${address}\n`);
  process.stdout.write(`${tokenNotice(!!github.status?.().authenticated)}\n`);
} catch (error) {
  console.error(error);
  process.exitCode = 1;
}
