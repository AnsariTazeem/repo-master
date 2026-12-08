import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { createApp } from './app.ts';
import { loadConfig } from './config/index.ts';
import { createGithubClient, tokenNotice } from './imports/github.ts';
import { createImporter } from './imports/importer.ts';
import { createImportService } from './imports/service.ts';
import { createIndexWorker } from './merges/index-worker.ts';
import { openStore } from './store/store.ts';

const config = loadConfig();
const clientRoot = resolve(import.meta.dirname, '../client');
const { gitRoot } = config;
const store = openStore(config.databasePath);
const github = createGithubClient({ token: config.github.token });
const indexWorker = config.workers > 0 ? createIndexWorker({ store, gitRoot, concurrency: config.workers }) : undefined;
const importer = createImporter({ store, github, gitRoot, onIndexQueued: () => indexWorker?.pump() });
const app = createApp({
  store,
  github,
  imports: createImportService({ store, github, importer, gitRoot, limits: config.imports }),
  clientRoot: existsSync(resolve(clientRoot, 'index.html')) ? clientRoot : undefined,
  gitRoot,
  graph: store.graph,
  backgroundIndexing: true,
  limits: config.limits,
});

app.addHook('onClose', async () => {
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
