import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { createApp } from './app.ts';
import { parseLimit, parseTrustProxy } from './rate-limit.ts';
import { createGithubClient, tokenNotice } from './imports/github.ts';
import { createImporter } from './imports/importer.ts';
import { createImportService, parseAllowedOwners } from './imports/service.ts';
import { createIndexWorker, workerCount } from './merges/index-worker.ts';
import { defaultDatabasePath, openStore } from './store/store.ts';

const clientRoot = resolve(import.meta.dirname, '../client');
const store = openStore(resolve(process.env.REPO_MASTER_DATA ?? defaultDatabasePath));
const gitRoot = resolve(process.env.REPO_MASTER_GIT_ROOT ?? '.cache/git');
const github = createGithubClient();
const workers = workerCount(process.env.REPO_MASTER_WORKERS);
const indexWorker = workers > 0 ? createIndexWorker({ store, gitRoot, concurrency: workers }) : undefined;
const importer = createImporter({ store, github, gitRoot, onIndexQueued: () => indexWorker?.pump() });
const app = createApp({
  store,
  github,
  imports: createImportService({
    store,
    github,
    importer,
    gitRoot,
    limits: {
      maxGitBytes: parseLimit(process.env.REPO_MASTER_MAX_GIT_BYTES) ?? 20 * 1024 ** 3,
      maxRepositories: parseLimit(process.env.REPO_MASTER_MAX_REPOS) ?? 50,
      allowedOwners: parseAllowedOwners(process.env.REPO_MASTER_ALLOWED_OWNERS),
    },
  }),
  clientRoot: existsSync(resolve(clientRoot, 'index.html')) ? clientRoot : undefined,
  gitRoot,
  graph: store.graph,
  backgroundIndexing: true,
  limits: {
    importPerHour: parseLimit(process.env.REPO_MASTER_IMPORT_LIMIT) ?? 20,
    chatPerMinute: parseLimit(process.env.REPO_MASTER_CHAT_LIMIT) ?? 30,
    trustProxy: parseTrustProxy(process.env.REPO_MASTER_TRUST_PROXY),
  },
});

app.addHook('onClose', async () => {
  importer.stop();
  indexWorker?.stop();
  await importer.idle();
  await indexWorker?.idle();
  store.close();
});

try {
  const address = await app.listen({
    host: process.env.HOST ?? '127.0.0.1',
    port: Number(process.env.PORT ?? 3001),
  });
  importer.start(5_000);
  indexWorker?.start(2_000);
  process.stdout.write(`Repo Master listening at ${address}\n`);
  process.stdout.write(`${tokenNotice(!!github.status?.().authenticated)}\n`);
} catch (error) {
  console.error(error);
  process.exitCode = 1;
}
