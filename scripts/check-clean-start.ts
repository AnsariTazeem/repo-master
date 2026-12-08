// Starts from an empty data directory: prepares the reference merges, starts the server, then checks
// /api/health and one merge inventory. Uses REPO_MASTER_GIT_ROOT and REPO_MASTER_FETCH_BASE when set.
import { spawn, spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { inheritedEnvironment } from '../src/server/config/index.ts';
import { defaultCatalog } from '../src/server/repositories/catalog.ts';

const root = resolve(import.meta.dirname, '..');
const dataDir = mkdtempSync(join(tmpdir(), 'repo-master-clean-start-'));
const env = { ...inheritedEnvironment(), REPO_MASTER_DATA: join(dataDir, 'repo-master.db'), HOST: '127.0.0.1' };

const freePort = () =>
  new Promise<number>((resolvePort, reject) => {
    const probe = createServer();
    probe.once('error', reject);
    probe.listen(0, '127.0.0.1', () => {
      const { port } = probe.address() as { port: number };
      probe.close(() => resolvePort(port));
    });
  });

async function waitForHealth(base: string) {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    try {
      const response = await fetch(`${base}/api/health`);
      if (response.ok) return (await response.json()) as { status?: string };
    } catch {
      // The server is still starting.
    }
    await new Promise((done) => setTimeout(done, 100));
  }
  throw new Error('The server did not become healthy in time.');
}

let server: ReturnType<typeof spawn> | undefined;
try {
  const prepared = spawnSync('node', ['scripts/prepare-examples.ts'], { cwd: root, env, stdio: 'inherit' });
  if (prepared.status !== 0) throw new Error('examples:prepare failed.');

  const port = await freePort();
  server = spawn('node', ['src/server/main.ts'], { cwd: root, env: { ...env, PORT: String(port) }, stdio: 'inherit' });
  const base = `http://127.0.0.1:${port}`;

  const health = await waitForHealth(base);
  if (health.status !== 'ok') throw new Error(`Unexpected health reply: ${JSON.stringify(health)}`);

  const repository = defaultCatalog[0];
  const merge = repository.merges[0];
  const response = await fetch(`${base}/api/repositories/${repository.owner}/${repository.name}/merges/${merge.number}/inventory`);
  const inventory = (await response.json()) as { state?: string; files?: unknown[] };
  if (!response.ok || inventory.state !== 'available' || !inventory.files?.length) {
    throw new Error(`Inventory for ${repository.owner}/${repository.name}#${merge.number} is not available.`);
  }
  process.stdout.write(`Clean start OK: health ok, ${inventory.files.length} changed files in ${repository.owner}/${repository.name}#${merge.number}.\n`);
} catch (error) {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
} finally {
  server?.kill();
  rmSync(dataDir, { recursive: true, force: true });
}
