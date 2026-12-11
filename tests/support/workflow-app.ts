import { fixtureCatalog } from './repository-fixtures.ts';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createApp } from '../../src/server/app.ts';
import { createImportService } from '../../src/server/jobs/import-service.ts';
import type { Importer } from '../../src/server/jobs/importer.ts';
import { createGithubClient } from '../../src/server/repositories/github.ts';
import { openStore } from '../../src/server/store/store.ts';
import { mockGithubFetch } from './mock-github.ts';

export interface WorkflowApp {
  url: string;
  close(): Promise<void>;
}

/** Builds the browser bundle into a private folder so the check does not depend on a previous build. */
export function buildClient(): { directory: string; remove(): void } {
  const parent = mkdtempSync(join(tmpdir(), 'repo-master-client-'));
  const directory = join(parent, 'client');
  execFileSync(process.execPath, [resolve('node_modules/vite/bin/vite.js'), 'build', '--outDir', directory, '--emptyOutDir', '--logLevel', 'error'], { stdio: 'pipe' });
  return { directory, remove: () => rmSync(parent, { recursive: true, force: true }) };
}

/** The real application over the pinned Rocket.Chat fixture, with a stand-in for GitHub and per-visitor collections. */
export async function startWorkflowApp(clientRoot: string, gitRoot: string): Promise<WorkflowApp> {
  const store = openStore(':memory:', fixtureCatalog);
  const { fetch } = mockGithubFetch({
    '/repos/RocketChat/Rocket.Chat': { name: 'Rocket.Chat', default_branch: 'develop', owner: { login: 'RocketChat' } },
  });
  const importer = { kick() {}, start() {}, stop() {}, idle: async () => {} } as unknown as Importer;
  const github = createGithubClient({ fetch });
  const imports = createImportService({ store, github, importer, limits: { maxPerVisitor: 20 } });
  const app = createApp({ store, github, imports, clientRoot, gitRoot, graph: store.graph, visitors: store });
  await app.listen({ host: '127.0.0.1', port: 0 });
  const { port } = app.server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}`,
    close: async () => {
      await app.close();
      store.close();
    },
  };
}
