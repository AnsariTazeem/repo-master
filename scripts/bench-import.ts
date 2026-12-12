// Times an import of a generated repository with merged pull requests against a local remote and a delayed
// GitHub stand-in. Prints the time until the repository is browsable and until every merge is resolved.
// Usage: node scripts/bench-import.ts [--pulls 30] [--latency-ms 150] [--concurrency 4]
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createImporter } from '../src/server/jobs/importer.ts';
import { openStore } from '../src/server/store/store.ts';
import { createManyPullsRemote } from '../tests/support/many-pulls-remote.ts';

const option = (name: string, fallback: number) => {
  const index = process.argv.indexOf(`--${name}`);
  const value = index >= 0 ? Number(process.argv[index + 1]) : fallback;
  return Number.isFinite(value) && value > 0 ? value : fallback;
};
const pulls = option('pulls', 30);
const latencyMs = option('latency-ms', 150);
const concurrency = option('concurrency', 4);

const remote = createManyPullsRemote(pulls);
const work = mkdtempSync(join(tmpdir(), 'repo-master-bench-'));
const store = openStore(':memory:', []);
try {
  const { client } = remote.github({ delayMs: latencyMs, listing: () => new Promise((resolve) => setTimeout(resolve, latencyMs)) });
  const importer = createImporter({ store, github: client, gitRoot: work, remoteUrl: () => remote.path, mergeConcurrency: concurrency, retryDelayMs: 0 });
  store.enqueueImport({ owner: 'acme', name: 'widgets', defaultBranch: 'main', limit: pulls }, Date.now());
  const started = performance.now();
  let browsableAt: number | undefined;
  const watcher = setInterval(() => {
    const status = store.repositories()[0]?.status;
    if (browsableAt === undefined && (status === 'browsable' || status === 'ready' || status === 'partial')) browsableAt = performance.now() - started;
  }, 5);
  await importer.drain();
  clearInterval(watcher);
  const allReady = performance.now() - started;
  const repository = store.repositories()[0];
  const resolved = repository.merges.filter((merge) => merge.status === 'ready' || merge.status === 'partial').length;
  const seconds = (milliseconds: number) => `${(milliseconds / 1000).toFixed(2)} s`;
  process.stdout.write(
    [
      `pull requests: ${pulls} (${resolved} resolved), GitHub latency ${latencyMs} ms per call, concurrency ${concurrency}`,
      `time to browsable: ${seconds(browsableAt ?? allReady)}`,
      `time to all merges ready: ${seconds(allReady)}`,
      `final status: ${repository.status}`,
      '',
    ].join('\n'),
  );
} finally {
  store.close();
  remote.cleanup();
  rmSync(work, { recursive: true, force: true });
}
