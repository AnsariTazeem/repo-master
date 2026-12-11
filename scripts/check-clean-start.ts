// Starts from an empty data directory: prepares the reference merges, starts the server, then checks
// /api/health and one merge inventory. Uses REPO_MASTER_GIT_ROOT and REPO_MASTER_FETCH_BASE when set.
import { spawn, spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { inheritedEnvironment, loadConfig } from '../src/server/config/index.ts';
import { defaultCatalog } from '../src/server/repositories/catalog.ts';

const root = resolve(import.meta.dirname, '..');
const dataDir = mkdtempSync(join(tmpdir(), 'repo-master-clean-start-'));
const env = { ...inheritedEnvironment(), REPO_MASTER_DATA: join(dataDir, 'repo-master.db'), HOST: '127.0.0.1', PORT: '0' };

let stop: (() => Promise<void>) | undefined;
try {
  const prepared = spawnSync(process.execPath, ['scripts/prepare-examples.ts'], { cwd: root, env, stdio: 'inherit' });
  if (prepared.error) throw prepared.error;
  if (prepared.status !== 0) throw new Error('examples:prepare failed.');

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
    const timer = setTimeout(() => reject(new Error('The server did not start in time.')), 10_000);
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
  const request = (path: string, init?: RequestInit) => fetch(`${base}${path}`, { headers, signal: AbortSignal.timeout(15_000), ...init });

  const page = await request('/');
  if (!page.ok || !page.headers.get('content-type')?.includes('text/html')) throw new Error('The built application did not serve its HTML.');
  const health = await request('/api/health');
  if (!health.ok || (await health.json()).status !== 'ok') throw new Error(`Unexpected health response (${health.status}).`);

  const repository = defaultCatalog[0];
  const merge = repository.merges[0];
  const repositoryName = `${repository.owner}/${repository.name}`;
  const inventoryPath = `/api/repositories/${repositoryName}/merges/${merge.number}/inventory`;
  if ((await request(inventoryPath)).status !== 404) throw new Error('A new visitor could read a repository outside their collection.');
  headers.set('content-type', 'application/json');
  const added = await request('/api/repositories', { method: 'POST', body: JSON.stringify({ url: `https://github.com/${repositoryName}` }) });
  const cookie = added.headers.getSetCookie()[0]?.split(';', 1)[0];
  if (added.status !== 202 || !cookie) throw new Error(`Could not add the reference repository (${added.status}).`);
  headers.delete('content-type');
  headers.set('cookie', cookie);
  const response = await request(inventoryPath);
  const inventory = (await response.json()) as { state?: string; files?: unknown[] };
  if (!response.ok || inventory.state !== 'available' || !inventory.files?.length) {
    throw new Error(`Inventory for ${repository.owner}/${repository.name}#${merge.number} is not available.`);
  }
  await stop();
  stop = undefined;
  process.stdout.write(`Clean start OK: health ok, ${inventory.files.length} changed files in ${repositoryName}#${merge.number}.\n`);
} catch (error) {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
} finally {
  await stop?.().catch(() => { process.exitCode = 1; });
  rmSync(dataDir, { recursive: true, force: true });
}
