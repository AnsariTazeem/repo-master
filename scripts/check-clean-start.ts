// Starts the built server with empty storage and verifies the application's initial state.
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { DatabaseSync } from 'node:sqlite';
import { inheritedEnvironment, loadConfig } from '../src/server/config/index.ts';

const root = resolve(import.meta.dirname, '..');
const dataDir = mkdtempSync(join(tmpdir(), 'repo-master-clean-start-'));
const gitRoot = join(dataDir, 'git');
const databasePath = join(dataDir, 'repo-master.db');
const env = {
  ...inheritedEnvironment(),
  REPO_MASTER_DATA: databasePath,
  REPO_MASTER_GIT_ROOT: gitRoot,
  HOST: '127.0.0.1',
  PORT: '0',
};

let stop: (() => Promise<void>) | undefined;
try {
  const server = spawn(process.execPath, ['dist/server/main.js'], { cwd: root, env, stdio: ['ignore', 'pipe', 'inherit'] });
  const closed = new Promise<number | null>((done) => server.once('close', done));
  stop = async () => {
    server.kill('SIGTERM');
    const timeout = setTimeout(() => server.kill('SIGKILL'), 10_000);
    try {
      const code = await closed;
      if (code !== 0) throw new Error('The server did not shut down cleanly.');
    } finally {
      clearTimeout(timeout);
    }
  };
  const output = createInterface({ input: server.stdout });
  output.on('line', (line) => process.stdout.write(`${line}\n`));
  const base = await new Promise<string>((ready, reject) => {
    const timer = setTimeout(() => reject(new Error('The server did not start in time.')), 60_000);
    server.once('error', reject);
    server.once('close', (code) => {
      clearTimeout(timer);
      reject(new Error(`The server exited before startup (code ${code}).`));
    });
    output.on('line', (line) => {
      const address = /^Repo Master listening at (http:\/\/127\.0\.0\.1:\d+)$/.exec(line)?.[1];
      if (address) {
        clearTimeout(timer);
        ready(address);
      }
    });
  });
  const headers = new Headers();
  const { originSecret } = loadConfig(env);
  if (originSecret) headers.set('x-origin-secret', originSecret);
  const request = (path: string) => fetch(`${base}${path}`, { headers, signal: AbortSignal.timeout(15_000) });

  const page = await request('/');
  if (!page.ok || !page.headers.get('content-type')?.includes('text/html')) throw new Error('The built application did not serve its HTML.');
  const health = await request('/api/health');
  if (!health.ok || (await health.json()).status !== 'ok') throw new Error(`Unexpected health response (${health.status}).`);

  const response = await request('/api/repositories');
  const list = (await response.json()) as { repositories?: unknown[] };
  if (!response.ok || !Array.isArray(list.repositories) || list.repositories.length) throw new Error('A new visitor did not start with an empty collection.');
  if (existsSync(gitRoot)) throw new Error('The server created Git data before a repository was submitted.');
  await stop();
  stop = undefined;
  const database = new DatabaseSync(databasePath, { readOnly: true });
  try {
    if (database.prepare('SELECT COUNT(*) AS total FROM repositories').get()?.total !== 0) {
      throw new Error('The server stored repository data before a repository was submitted.');
    }
  } finally {
    database.close();
  }
  process.stdout.write('Clean start OK: application healthy, empty collection, no Git data.\n');
} catch (error) {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
} finally {
  await stop?.().catch(() => { process.exitCode = 1; });
  rmSync(dataDir, { recursive: true, force: true });
}
