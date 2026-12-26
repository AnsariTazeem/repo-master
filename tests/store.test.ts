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
  mkdirSync(dirname(path), { recursive: true });
  // Build the actual historical schema so later migrations need no manual reversal.
  const cleanup = migrations.findIndex((migration) => migration.includes('DELETE FROM repositories WHERE id IN'));
  const previous = new DatabaseSync(path);
  try {
    previous.exec('PRAGMA foreign_keys = ON');
    for (const sql of migrations.slice(0, cleanup)) previous.exec(sql);
    previous.exec(`PRAGMA user_version = ${cleanup};
      INSERT INTO repositories (id, owner, name, default_branch, branch, status) VALUES
        (1, 'acme', 'seeded', 'main', NULL, 'active'),
        (2, 'acme', 'imported', 'main', 'main', 'queued');
      INSERT INTO visitors (id, created_at) VALUES ('visitor', 0);
      INSERT INTO collection_entries (visitor_id, repository_id, added_at) VALUES
        ('visitor', 1, 0), ('visitor', 2, 0);
      INSERT INTO import_jobs (id, repository_id, branch, merge_limit, status, max_attempts, run_after)
        VALUES (1, 2, 'main', 30, 'queued', 3, 0);`);
    const insertMerge = previous.prepare(
      "INSERT INTO merges (repository_id, number, url, before, landed, basis) VALUES (?, 1, ?, ?, ?, 'squash')",
    );
    insertMerge.run(1, 'https://github.com/acme/seeded/pull/1', 'a'.repeat(40), 'b'.repeat(40));
    insertMerge.run(2, 'https://github.com/acme/imported/pull/1', 'c'.repeat(40), 'd'.repeat(40));
  } finally {
    previous.close();
  }

  const upgraded = openStore(path);
  context.after(() => upgraded.close());
  strictEqual(schemaVersion(path), migrations.length);
  deepStrictEqual([...upgraded.members('visitor')], []);
  deepStrictEqual(upgraded.repositories(), []);
  deepStrictEqual(upgraded.savedAddresses('visitor'),[{owner:'acme',name:'imported',branch:'main',state:'reopen-required'}]);
  strictEqual(upgraded.wasRetired('acme','imported'),true);
  strictEqual(upgraded.wasRetired('acme','seeded'),false);
  strictEqual(upgraded.jobState(1)?.status, 'failed');
  strictEqual(findMerge(upgraded, 'acme', 'imported', 1),undefined);
  const retained=new DatabaseSync(path);
  try {
    strictEqual(retained.prepare('SELECT count(*) n FROM repositories WHERE id=1').get()?.n,0);
    strictEqual(retained.prepare('SELECT count(*) n FROM repositories WHERE id=2 AND identity_blocked=1').get()?.n,1);
    strictEqual(retained.prepare("SELECT count(*) n FROM collection_entries WHERE visitor_id='visitor' AND repository_id=2").get()?.n,1);
    strictEqual(retained.prepare('SELECT basis FROM merges WHERE repository_id=2 AND number=1').get()?.basis,'squash');
    strictEqual(retained.prepare('SELECT count(*) n FROM merges WHERE repository_id=1').get()?.n,0);
  } finally { retained.close(); }
  strictEqual(upgraded.enqueueImport({ owner: 'acme', name: 'seeded', defaultBranch: 'main' }, 1).created, true);
  deepStrictEqual(listMerges(upgraded, 'acme', 'seeded'), []);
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
