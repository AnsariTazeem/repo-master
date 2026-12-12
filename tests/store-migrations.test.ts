import { deepStrictEqual, ok, strictEqual } from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { embeddingMigration } from '../src/server/embeddings/index.ts';
import { graphMigration } from '../src/server/indexing/index.ts';
import { sieUsageMigration } from '../src/server/sie/index.ts';
import { migrations, openStore, schemaVersion } from '../src/server/store/store.ts';

const normalize = (sql: string) => sql.replace(/\s+/g, ' ').trim();

// Frozen copy of the migrations that shipped before the git size and queue priority changes. Databases
// at these versions exist, so the list must remain an unchanged prefix of `migrations`.
const shippedMigrations = [
  "CREATE TABLE repositories ( id INTEGER PRIMARY KEY, owner TEXT NOT NULL, name TEXT NOT NULL, default_branch TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'active', UNIQUE (owner, name) ); CREATE TABLE merges ( id INTEGER PRIMARY KEY, repository_id INTEGER NOT NULL REFERENCES repositories(id) ON DELETE CASCADE, number INTEGER NOT NULL, url TEXT NOT NULL, before TEXT NOT NULL, landed TEXT NOT NULL, basis TEXT NOT NULL CHECK (basis IN ('merge-commit', 'squash', 'rebase', 'submitted-patch')), merged_at TEXT, UNIQUE (repository_id, number) );",
  "ALTER TABLE repositories ADD COLUMN branch TEXT; ALTER TABLE repositories ADD COLUMN failure_reason TEXT; CREATE TABLE merges_next ( id INTEGER PRIMARY KEY, repository_id INTEGER NOT NULL REFERENCES repositories(id) ON DELETE CASCADE, number INTEGER NOT NULL, url TEXT NOT NULL, before TEXT NOT NULL, landed TEXT NOT NULL, basis TEXT CHECK (basis IN ('merge-commit', 'squash', 'rebase', 'submitted-patch')), merged_at TEXT, status TEXT NOT NULL DEFAULT 'ready' CHECK (status IN ('queued', 'importing', 'ready', 'partial', 'failed')), reason TEXT, label TEXT, UNIQUE (repository_id, number) ); INSERT INTO merges_next (id, repository_id, number, url, before, landed, basis, merged_at) SELECT id, repository_id, number, url, before, landed, basis, merged_at FROM merges; DROP TABLE merges; ALTER TABLE merges_next RENAME TO merges; CREATE TABLE import_jobs ( id INTEGER PRIMARY KEY, repository_id INTEGER NOT NULL REFERENCES repositories(id) ON DELETE CASCADE, branch TEXT NOT NULL, merge_limit INTEGER NOT NULL, status TEXT NOT NULL CHECK (status IN ('queued', 'running', 'done', 'failed')), attempts INTEGER NOT NULL DEFAULT 0, max_attempts INTEGER NOT NULL, run_after INTEGER NOT NULL, lease_expires_at INTEGER, attempt_token TEXT, failure_reason TEXT ); CREATE INDEX import_jobs_due ON import_jobs (status, run_after);",
  graphMigration,
  "ALTER TABLE merges ADD COLUMN title TEXT; ALTER TABLE merges ADD COLUMN author TEXT; ALTER TABLE import_jobs ADD COLUMN mode TEXT NOT NULL DEFAULT 'refresh'; CREATE TABLE import_cursors ( repository_id INTEGER NOT NULL REFERENCES repositories(id) ON DELETE CASCADE, branch TEXT NOT NULL, oldest_merged_at TEXT, oldest_number INTEGER, newest_merged_at TEXT, newest_number INTEGER, exhausted INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (repository_id, branch) );",
  "ALTER TABLE import_jobs ADD COLUMN kind TEXT NOT NULL DEFAULT 'import'; ALTER TABLE import_jobs ADD COLUMN merge_number INTEGER; ALTER TABLE import_jobs ADD COLUMN outcome TEXT; ALTER TABLE import_jobs ADD COLUMN progress_done INTEGER NOT NULL DEFAULT 0; ALTER TABLE import_jobs ADD COLUMN progress_total INTEGER NOT NULL DEFAULT 0; CREATE INDEX import_jobs_merge ON import_jobs (repository_id, kind, merge_number);",
  "ALTER TABLE repositories ADD COLUMN last_used_at INTEGER;",
  "CREATE TABLE visitors ( id TEXT PRIMARY KEY, created_at INTEGER NOT NULL ); CREATE TABLE collection_entries ( visitor_id TEXT NOT NULL REFERENCES visitors(id) ON DELETE CASCADE, repository_id INTEGER NOT NULL REFERENCES repositories(id) ON DELETE CASCADE, added_at INTEGER NOT NULL, PRIMARY KEY (visitor_id, repository_id) ); CREATE INDEX collection_entries_repository ON collection_entries (repository_id);",
  "ALTER TABLE visitors ADD COLUMN active_at INTEGER;",
  sieUsageMigration,
  embeddingMigration,
  "DELETE FROM graph_snapshots WHERE repository IN (SELECT owner || '/' || name FROM repositories WHERE status = 'active' AND branch IS NULL AND NOT EXISTS (SELECT 1 FROM import_jobs WHERE repository_id = repositories.id AND kind = 'import')); DELETE FROM embedding_units WHERE repository IN (SELECT owner || '/' || name FROM repositories WHERE status = 'active' AND branch IS NULL AND NOT EXISTS (SELECT 1 FROM import_jobs WHERE repository_id = repositories.id AND kind = 'import')); DELETE FROM embedding_progress WHERE repository IN (SELECT owner || '/' || name FROM repositories WHERE status = 'active' AND branch IS NULL AND NOT EXISTS (SELECT 1 FROM import_jobs WHERE repository_id = repositories.id AND kind = 'import')); DELETE FROM repositories WHERE id IN (SELECT id FROM repositories WHERE status = 'active' AND branch IS NULL AND NOT EXISTS (SELECT 1 FROM import_jobs WHERE repository_id = repositories.id AND kind = 'import'));",
  "ALTER TABLE import_jobs ADD COLUMN visitor_id TEXT; ALTER TABLE import_jobs ADD COLUMN claimed_at INTEGER;",
];
const withoutVisitorJobs = shippedMigrations.length - 1;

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
  const hasVisitorJobs = count === shippedMigrations.length;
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
    deepStrictEqual(rows(db, 'SELECT owner, name FROM repositories'), [{ owner: 'acme', name: 'widgets' }]);
    deepStrictEqual(rows(db, 'SELECT id FROM visitors'), [{ id: 'visitor-1' }]);
    deepStrictEqual(rows(db, 'SELECT status, visitor_id, priority FROM import_jobs'), [{ status: 'queued', visitor_id: visitorId, priority: 0 }]);
    for (const column of ['git_bytes', 'head_revision']) ok(columns(db, 'repositories').includes(column), column);
    for (const column of ['priority', 'visitor_id', 'claimed_at']) ok(columns(db, 'import_jobs').includes(column), column);
    ok(columns(db, 'embed_usage').includes('tokens'));
  } finally {
    db.close();
  }
}

test('keeps shipped migrations as an unchanged prefix of the list', () => {
  deepStrictEqual(migrations.slice(0, shippedMigrations.length).map(normalize), shippedMigrations.map(normalize));
});

test('upgrades a database that already ran the visitor job migration', (context) => {
  const path = tempDatabase(context);
  databaseAt(path, shippedMigrations.length);
  assertUpgraded(path, 'visitor-1');
});

test('upgrades a database from before the visitor job migration', (context) => {
  const path = tempDatabase(context);
  databaseAt(path, withoutVisitorJobs);
  assertUpgraded(path, null);
});

test('migrates a new database from version zero', (context) => {
  const path = tempDatabase(context);
  openStore(path).close();
  strictEqual(schemaVersion(path), migrations.length);
});
