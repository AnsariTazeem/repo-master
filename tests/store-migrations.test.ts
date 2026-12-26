import { deepStrictEqual, ok, strictEqual, throws } from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { migrations, openStore, schemaVersion } from '../src/server/store/store.ts';
import shippedMigrations from './support/shipped-migrations.json' with { type: 'json' };

const normalize = (sql: string) => sql.replace(/\s+/g, ' ').trim();

// Append new SQL to the fixture in the same change as the migration. Keep the shipped entries in place.
function assertShippedOrder(candidate: readonly string[]) {
  deepStrictEqual(candidate.slice(0, shippedMigrations.length).map(normalize), shippedMigrations.map(normalize));
}

const visitorJobsVersion = 12;

const tempDatabase = (context: { after(fn: () => void): void }) => {
  const dir = mkdtempSync(join(tmpdir(), 'repo-master-migrations-'));
  context.after(() => rmSync(dir, { recursive: true, force: true }));
  return join(dir, 'repo-master.db');
};

const rows = (db: DatabaseSync, sql: string) => db.prepare(sql).all().map((row) => ({ ...row }));
const columns = (db: DatabaseSync, table: string) => rows(db, `PRAGMA table_info(${table})`).map((column) => column.name);

function databaseAt(path: string, count: number) {
  const db = new DatabaseSync(path);
  for (let version = 0; version < count; version += 1) db.exec(shippedMigrations[version]);
  db.exec(`PRAGMA user_version = ${count}`);
  db.exec(`INSERT INTO repositories (id, owner, name, default_branch, status, branch) VALUES (1, 'acme', 'widgets', 'main', 'active', 'main')`);
  db.exec(`INSERT INTO visitors (id, created_at) VALUES ('visitor-1', 1)`);
  const hasVisitorJobs = count >= visitorJobsVersion;
  db.exec(
    `INSERT INTO import_jobs (id, repository_id, branch, merge_limit, status, max_attempts, run_after${hasVisitorJobs ? ', visitor_id' : ''})
     VALUES (1, 1, 'main', 10, 'queued', 3, 0${hasVisitorJobs ? `, 'visitor-1'` : ''})`,
  );
  db.close();
}

function assertUpgraded(path: string, visitorId: string | null) {
  openStore(path).close();
  strictEqual(schemaVersion(path), migrations.length);
  const db = new DatabaseSync(path);
  try {
    deepStrictEqual(rows(db, 'SELECT id,owner,name,identity_blocked FROM repositories'), [{ id:1, owner:'@retired',name:'1',identity_blocked:1 }]);
    deepStrictEqual(rows(db,'SELECT repository_id,owner,name FROM retired_repository_addresses'),[{repository_id:1,owner:'acme',name:'widgets'}]);
    deepStrictEqual(rows(db,'PRAGMA foreign_key_check'),[]);
    deepStrictEqual(rows(db,'PRAGMA integrity_check'),[{integrity_check:'ok'}]);
    deepStrictEqual(rows(db, 'SELECT id FROM visitors'), [{ id: 'visitor-1' }]);
    deepStrictEqual(rows(db, 'SELECT status, visitor_id, priority FROM import_jobs'), [{ status: 'failed', visitor_id: visitorId, priority: 0 }]);
    for (const column of ['git_bytes', 'head_revision']) ok(columns(db, 'repositories').includes(column), column);
    for (const column of ['priority', 'visitor_id', 'claimed_at']) ok(columns(db, 'import_jobs').includes(column), column);
    ok(columns(db, 'embed_usage').includes('tokens'));
  } finally {
    db.close();
  }
}

test('keeps shipped migrations as an unchanged prefix of the list', () => {
  assertShippedOrder(migrations);
});

test('detects an inserted or reordered migration and accepts an appended one', () => {
  const added = 'CREATE TABLE upgrade_check (id INTEGER PRIMARY KEY);';
  const prefix = shippedMigrations.slice(0, -2);
  const [penultimate, last] = shippedMigrations.slice(-2);
  throws(() => assertShippedOrder([...prefix, penultimate, added, last]), { code: 'ERR_ASSERTION' });
  throws(() => assertShippedOrder([...prefix, last, penultimate]), { code: 'ERR_ASSERTION' });
  assertShippedOrder([...shippedMigrations, added]);
});

test('reopens a database at the latest shipped version without losing its rows', (context) => {
  const path = tempDatabase(context);
  databaseAt(path, shippedMigrations.length);
  assertUpgraded(path, 'visitor-1');
});

test('adds the graph parse cache and scope to a database at version 18', (context) => {
  const path = tempDatabase(context);
  databaseAt(path, 18);
  assertUpgraded(path, 'visitor-1');
  const store = openStore(path);
  context.after(() => store.close());
  const parse = Uint8Array.of(1, 2, 3);
  strictEqual(store.wasRetired('acme','widgets'),true);
  strictEqual(store.accessIdentity('acme','widgets'),undefined);
  // Parse cleanup still works for an ordinary fresh fixture, not by mutating a retained address.
  store.enqueueImport({owner:'acme',name:'parse-fixture',defaultBranch:'main'},1);
  store.graph.saveParse('acme/parse-fixture', 'blob', 'src/index.ts', parse);
  deepStrictEqual(store.graph.readParse('acme/parse-fixture', 'blob', 'src/index.ts'), parse);
  strictEqual(store.removeRepository('acme', 'parse-fixture'),true);
  strictEqual(store.graph.countParses('acme/parse-fixture'), 0);
});

test('upgrades a database that already ran the visitor job migration', (context) => {
  const path = tempDatabase(context);
  databaseAt(path, visitorJobsVersion);
  assertUpgraded(path, 'visitor-1');
});

test('upgrades a database from before the visitor job migration', (context) => {
  const path = tempDatabase(context);
  databaseAt(path, visitorJobsVersion - 1);
  assertUpgraded(path, null);
});

test('migrates a new database from version zero', (context) => {
  const path = tempDatabase(context);
  openStore(path).close();
  strictEqual(schemaVersion(path), migrations.length);
});
