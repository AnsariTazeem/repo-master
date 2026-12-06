import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { createApp } from './app.ts';

const clientRoot = resolve(import.meta.dirname, '../client');
const app = createApp({
  clientRoot: existsSync(resolve(clientRoot, 'index.html')) ? clientRoot : undefined,
  gitRoot: resolve(process.env.REPO_MASTER_GIT_ROOT ?? '.cache/git'),
});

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
