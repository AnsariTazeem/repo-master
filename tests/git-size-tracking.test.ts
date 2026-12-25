import { strictEqual } from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { directoryBytes } from '../src/server/git/index.ts';
import { createImporter } from '../src/server/jobs/importer.ts';
import { createImportService } from '../src/server/jobs/import-service.ts';
import { localRepositoryPath } from '../src/server/merges/index.ts';
import { createGithubClient } from '../src/server/repositories/github.ts';
import type { GithubClient } from '../src/server/repositories/github.ts';
import { openStore } from '../src/server/store/store.ts';
import { createLandingRemote } from './support/landing-fixture.ts';
import { mockGithubFetch } from './support/mock-github.ts';

test('adding a repository does not read the Git data directory', async (context) => {
  const root = mkdtempSync(join(tmpdir(), 'repo-master-size-'));
  const store = openStore(':memory:', []);
  context.after(() => {
    store.close();
    rmSync(root, { recursive: true, force: true });
  });
  // The directory holds far more than the cap, but the tracked size is zero, so only a directory walk could refuse the add.
  mkdirSync(join(root, 'acme', 'old.git'), { recursive: true });
  writeFileSync(join(root, 'acme', 'old.git', 'pack'), Buffer.alloc(5000));
  const github = {
    repository: async (owner: string, name: string) => ({ owner, name, defaultBranch: 'main' }),
    branchExists: async () => true,
  } as unknown as GithubClient;
  const service = createImportService({ store, github, importer: { kick() {} } as never, gitRoot: root, limits: { maxGitBytes: 100 } });
  const added = await service.submit({ url: 'https://github.com/acme/new' });
  strictEqual(added.status, 'queued');
});

test('tracked size follows fetches and drops when a repository is removed', async (context) => {
  const remote = createLandingRemote();
  const work = mkdtempSync(join(tmpdir(), 'repo-master-size-'));
  const store = openStore(':memory:', []);
  const { fetch } = mockGithubFetch({
    '/repos/acme/widgets': { owner: { login: 'acme' }, name: 'widgets', private: false, default_branch: 'main' },
    '/repos/acme/widgets/pulls?state=closed&base=main&sort=updated&direction=desc&per_page=10&page=1': [],
    ...remote.routes('acme', 'widgets'),
  });
  const importer = createImporter({
    store,
    github: createGithubClient({ fetch }),
    gitRoot: work,
    remoteUrl: () => remote.path,
    retryDelayMs: 0,
  });
  context.after(() => {
    store.close();
    remote.cleanup();
    rmSync(work, { recursive: true, force: true });
  });
  const { repositoryId } = store.enqueueImport({ owner: 'acme', name: 'widgets', defaultBranch: 'main' }, 0);
  strictEqual(store.gitBytes(), 0);
  await importer.drain();
  const actual = await directoryBytes(localRepositoryPath(work, { owner: 'acme', name: 'widgets' }));
  strictEqual(actual > 0, true);
  strictEqual(store.repositoryGitBytes('acme', 'widgets'), actual);
  strictEqual(store.gitBytes(), actual);
  strictEqual(store.unmeasuredRepositories().length, 0);
  store.removeRepository('acme', 'widgets');
  strictEqual(store.gitBytes(), 0);
  void repositoryId;
});

test('repositories stored before sizes were tracked are measured on start', async (context) => {
  const work = mkdtempSync(join(tmpdir(), 'repo-master-size-'));
  const store = openStore(':memory:', []);
  const importer = createImporter({ store, github: {} as GithubClient, gitRoot: work });
  context.after(async () => {
    importer.stop();
    await importer.idle();
    store.close();
    rmSync(work, { recursive: true, force: true });
  });
  store.enqueueImport({ owner: 'acme', name: 'legacy', defaultBranch: 'main' }, Date.now() + 1e9);
  mkdirSync(join(work, 'acme', 'legacy.git'), { recursive: true });
  writeFileSync(join(work, 'acme', 'legacy.git', 'pack'), Buffer.alloc(321));
  strictEqual(store.unmeasuredRepositories().length, 1);
  importer.start(60_000);
  for (let i = 0; i < 50 && store.unmeasuredRepositories().length; i += 1) await new Promise((resolve) => setTimeout(resolve, 20));
  strictEqual(store.repositoryGitBytes('acme', 'legacy'), 321);
});
