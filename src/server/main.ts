import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { createApp } from './app.ts';
import { defaultDatabasePath, openStore } from './store/store.ts';

const clientRoot = resolve(import.meta.dirname, '../client');
const store = openStore(resolve(process.env.REPO_MASTER_DATA ?? defaultDatabasePath));
const app = createApp({
  store,
  clientRoot: existsSync(resolve(clientRoot, 'index.html')) ? clientRoot : undefined,
  gitRoot: resolve(process.env.REPO_MASTER_GIT_ROOT ?? '.cache/git'),
});

app.addHook('onClose', () => store.close());

try {
  const address = await app.listen({
    host: process.env.HOST ?? '127.0.0.1',
    port: Number(process.env.PORT ?? 3001),
  });
  process.stdout.write(`Repo Master listening at ${address}\n`);
} catch (error) {
  console.error(error);
  process.exitCode = 1;
}
