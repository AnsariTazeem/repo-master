import { rejects, strictEqual } from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { GithubClient } from '../src/server/repositories/github.ts';
import { RequestError } from '../src/server/repositories/repository-url.ts';
import { createApp } from '../src/server/app.ts';
import { buildGraph } from '../src/server/indexing/build-graph.ts';
import { createImportService } from '../src/server/jobs/import-service.ts';
import { findRepository } from '../src/server/repositories/catalog.ts';
import { openStore } from '../src/server/store/store.ts';

function setup(context: { after(fn: () => void): void }, maxGitBytes: number) {
  const root = mkdtempSync(join(tmpdir(), 'repo-master-evict-'));
  const store = openStore(':memory:', []);
  context.after(() => {
    store.close();
    rmSync(root, { recursive: true, force: true });
  });
  const github = {
    repository: async (owner: string, name: string) => ({ owner, name, defaultBranch: 'main' }),
    branchExists: async () => true,
  } as unknown as GithubClient;
  const service = createImportService({ store, github, importer: { kick() {} } as never, gitRoot: root, limits: { maxGitBytes } });
  /** Stores a repository with Git data of the given size, last used at the given time. */
  const seed = (owner: string, name: string, bytes: number, usedAt: number, pending = false) => {
    const { repositoryId } = store.enqueueImport({ owner, name, defaultBranch: 'main' }, usedAt);
    store.setGitBytes(repositoryId, bytes);
    if (!pending) store.completeJob(store.claimJob(usedAt, 1000)!);
    mkdirSync(join(root, owner, `${name}.git`), { recursive: true });
    writeFileSync(join(root, owner, `${name}.git`, 'pack'), Buffer.alloc(bytes));
  };
  const has = (owner: string, name: string) => !!findRepository(store, owner, name) || existsSync(join(root, owner, `${name}.git`));
  return { store, service, seed, has, root, submit: (name: string) => service.submit({ url: `https://github.com/acme/${name}` }) };
}

test('evicts least recently used repositories, removing Git data and rows, until the data fits', async (context) => {
  const { store, seed, has, submit } = setup(context, 250);
  seed('acme', 'oldest', 100, 1);
  seed('acme', 'middle', 100, 2);
  seed('acme', 'newest', 100, 3);
  store.touchRepository('acme', 'oldest', 10);
  await submit('fresh');
  strictEqual(has('acme', 'middle'), false);
  strictEqual(has('acme', 'oldest'), true);
  strictEqual(has('acme', 'newest'), true);
  strictEqual(has('acme', 'fresh'), true);
});

test('never evicts a repository with a pending job and refuses when nothing can go', async (context) => {
  const { seed, has, submit } = setup(context, 150);
  seed('acme', 'idle', 100, 1);
  seed('acme', 'busy', 100, 2, true);
  await submit('fresh');
  strictEqual(has('acme', 'idle'), false);
  strictEqual(has('acme', 'busy'), true);

  seed('acme', 'idle2', 100, 3, true);
  await rejects(submit('another'), (error) => error instanceof RequestError && error.status === 507 && /Git data limit/.test(error.message));
  strictEqual(has('acme', 'busy'), true);
  strictEqual(has('acme', 'idle2'), true);
});

test('removes merges, jobs and graph snapshots together with the repository', async (context) => {
  const { store, seed, submit } = setup(context, 50);
  const files = [{ path: 'a.ts', text: 'export function a() { return 1; }\n' }];
  const coverage = {
    directories: [], fileBudget: 600, fileCount: 1, sourceFileCount: 1, omittedFiles: 0,
    unresolvedCount: 0, externalCount: 0, outOfScopeCount: 0, gapCount: 0,
  };
  seed('acme', 'gone', 100, 1);
  const key = { repository: 'acme/gone', commit: 'a'.repeat(40) };
  store.graph.publishSnapshot({ ...key, facts: buildGraph(files, ['a.ts']), coverage, durationMs: 1 });
  store.saveMerge(1, { number: 7, url: 'https://github.com/acme/gone/pull/7', before: '', landed: '', status: 'queued' });
  strictEqual(store.mergeStatuses(1).size, 1);
  await submit('fresh');
  strictEqual(store.graph.findSnapshot(key), undefined);
  strictEqual(store.mergeStatuses(1).size, 0);
  strictEqual(findRepository(store, 'acme', 'gone'), undefined);
});

test('reading a repository through the API protects it from eviction', async (context) => {
  const { store, seed } = setup(context, 0);
  seed('acme', 'first', 10, 1);
  seed('acme', 'second', 10, 2);
  strictEqual(store.evictionCandidate()?.name, 'first');
  const app = createApp({ store });
  context.after(() => app.close());
  strictEqual((await app.inject('/api/repositories/acme/first/merges')).statusCode, 200);
  strictEqual(store.evictionCandidate()?.name, 'second');
});
