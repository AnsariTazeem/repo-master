import { fixtureCatalog } from './support/repository-fixtures.ts';
import { deepStrictEqual, strictEqual } from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { createApp } from '../src/server/app.ts';
import { findMerge, listMerges, listRepositories, type RepositoryRecord } from '../src/server/repositories/catalog.ts';
import { migrations, openStore, schemaVersion } from '../src/server/store/store.ts';

const tempDatabase = (context: { after(fn: () => void): void }) => {
  const dir = mkdtempSync(join(tmpdir(), 'repo-master-db-'));
  context.after(() => rmSync(dir, { recursive: true, force: true }));
  return join(dir, 'nested', 'repo-master.db');
};

test('runs migrations once and keeps the default catalog empty', (context) => {
  const path = tempDatabase(context);
  const first = openStore(path);
  const snapshot = first.repositories();
  first.close();
  strictEqual(schemaVersion(path), migrations.length);

  const second = openStore(path);
  context.after(() => second.close());
  strictEqual(schemaVersion(path), migrations.length);
  deepStrictEqual(second.repositories(), snapshot);
  deepStrictEqual(snapshot, []);
});

test('keeps imported data after closing and reopening', (context) => {
  const path = tempDatabase(context);
  const extra: RepositoryRecord[] = [
    {
      owner: 'acme',
      name: 'widgets',
      defaultBranch: 'main',
      merges: [{ number: 3, url: 'https://github.com/acme/widgets/pull/3', before: 'a'.repeat(40), landed: 'b'.repeat(40), basis: 'rebase' }],
    },
  ];
  openStore(path).close();
  openStore(path, extra).close();

  const reopened = openStore(path, []);
  context.after(() => reopened.close());
  const repositories = listRepositories(reopened);
  deepStrictEqual(repositories.map((repository) => `${repository.owner}/${repository.name}`), ['acme/widgets']);
  strictEqual(findMerge(reopened, 'acme', 'widgets', 3)?.basis, 'rebase');
  deepStrictEqual(listMerges(reopened, 'acme', 'missing'), []);
});

test('serves the same API responses from the store and from an injected catalog', async (context) => {
  const store = openStore(tempDatabase(context), fixtureCatalog);
  context.after(() => store.close());
  const fromStore = createApp({ store });
  const fromCatalog = createApp({ catalog: fixtureCatalog });
  context.after(() => Promise.all([fromStore.close(), fromCatalog.close()]));

  for (const url of ['/api/repositories', '/api/repositories/RocketChat/Rocket.Chat/merges']) {
    const [a, b] = await Promise.all([fromStore.inject(url), fromCatalog.inject(url)]);
    strictEqual(a.statusCode, 200);
    deepStrictEqual(a.json(), b.json());
  }
  const merges = (await fromStore.inject('/api/repositories/RocketChat/Rocket.Chat/merges')).json();
  deepStrictEqual(Object.keys(merges.merges[0]), ['number', 'url', 'before', 'landed', 'basis', 'status']);
  strictEqual((await fromStore.inject('/api/repositories/nobody/none/merges')).statusCode, 404);
});

test('upgrades a database created before indexing jobs were added', async (context) => {
  const { mkdirSync } = await import('node:fs');
  const { dirname } = await import('node:path');
  const path = tempDatabase(context);
  mkdirSync(dirname(path), { recursive: true });
  const old = new DatabaseSync(path);
  for (const sql of migrations.slice(0, 4)) old.exec(sql);
  old.exec('PRAGMA user_version = 4');
  old.close();

  const store = openStore(path);
  context.after(() => store.close());
  strictEqual(schemaVersion(path), migrations.length);
  const check = new DatabaseSync(path);
  const columns = (check.prepare('PRAGMA table_info(import_jobs)').all() as { name: string }[]).map((c) => c.name);
  check.close();
  for (const name of ['kind', 'merge_number', 'progress_done', 'mode']) strictEqual(columns.includes(name), true, name);
});

test('removes legacy seeded collections while preserving explicitly imported repositories', (context) => {
  const path = tempDatabase(context);
  const original = openStore(path, fixtureCatalog);
  const [seeded, imported] = fixtureCatalog;
  original.add('visitor', seeded.owner, seeded.name);
  const { jobId } = original.enqueueImport(imported, 0);
  original.add('visitor', imported.owner, imported.name);
  original.close();
  // Return the database to the schema it had before the cleanup migration ran.
  const cleanup = migrations.findIndex((migration) => migration.includes('DELETE FROM repositories WHERE id IN'));
  const previous = new DatabaseSync(path);
  previous.exec('ALTER TABLE import_jobs DROP COLUMN visitor_id; ALTER TABLE import_jobs DROP COLUMN claimed_at; ALTER TABLE import_jobs DROP COLUMN priority; DROP TABLE embed_usage; DROP TABLE sie_budget; DROP TABLE sie_cache;');
  previous.exec('ALTER TABLE repositories DROP COLUMN git_bytes; ALTER TABLE repositories DROP COLUMN head_revision;');
  previous.exec('ALTER TABLE sie_usage DROP COLUMN input_tokens; ALTER TABLE sie_usage DROP COLUMN output_tokens; DROP TABLE overview_summaries; DROP TABLE merge_views;');
  previous.exec('DROP TABLE graph_blob_parses; ALTER TABLE graph_snapshots DROP COLUMN scope; ALTER TABLE import_jobs DROP COLUMN index_version;');
  previous.exec(`PRAGMA user_version = ${cleanup}`);
  previous.close();

  const upgraded = openStore(path);
  context.after(() => upgraded.close());
  const remaining = `${imported.owner}/${imported.name}`;
  deepStrictEqual([...upgraded.members('visitor')], [remaining]);
  deepStrictEqual(upgraded.repositories().map(({ owner, name }) => `${owner}/${name}`), [remaining]);
  strictEqual(upgraded.jobState(jobId)?.status, 'queued');
  strictEqual(upgraded.enqueueImport(seeded, 1).created, true);
  deepStrictEqual(listMerges(upgraded, seeded.owner, seeded.name), []);
});

test('a database created before the chat tables upgrades and gains them', (context) => {
  const path = tempDatabase(context);
  mkdirSync(dirname(path), { recursive: true });
  const old = new DatabaseSync(path);
  const beforeChat = migrations.findIndex((sql) => sql.includes('CREATE TABLE sie_budget'));
  for (const sql of migrations.slice(0, beforeChat)) old.exec(sql);
  old.exec(`PRAGMA user_version = ${beforeChat}`);
  old.close();

  const upgraded = openStore(path);
  context.after(() => upgraded.close());
  strictEqual(schemaVersion(path), migrations.length);
  upgraded.sieBudget.add(5, 2);
  deepStrictEqual(upgraded.sieBudget.today(), { input: 5, output: 2 });
});

test('chat and overview tokens count against one daily budget', (context) => {
  const store = openStore(':memory:');
  context.after(() => store.close());
  const limits = { dailyInputTokens: 100, dailyOutputTokens: 50 };
  store.sieBudget.add(60, 10);
  store.sieUsage.record({ model: 'm', operation: 'chat', latencyMs: 1, creditsCharged: 0, ok: true, inputTokens: 30, outputTokens: 5 });
  deepStrictEqual(store.sieBudget.today(), { input: 90, output: 15 });
  deepStrictEqual(store.sieUsage.usageToday(), { credits: 0, inputTokens: 90, outputTokens: 15 });
  strictEqual(store.sieBudget.exhausted(limits), false);
  store.sieUsage.record({ model: 'm', operation: 'chat', latencyMs: 1, creditsCharged: 0, ok: true, inputTokens: 10, outputTokens: 0 });
  strictEqual(store.sieBudget.exhausted(limits), true);
});
