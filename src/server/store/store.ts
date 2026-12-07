import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { createGraphStore, graphMigration, type GraphStore } from '../graph/graph-store.ts';
import { defaultCatalog, type CatalogSource, type MergeBasis, type RepositoryRecord } from '../merges/catalog.ts';

export const defaultDatabasePath = '.cache/data/repo-master.db';

const migrations = [
  `CREATE TABLE repositories (
     id INTEGER PRIMARY KEY,
     owner TEXT NOT NULL,
     name TEXT NOT NULL,
     default_branch TEXT NOT NULL,
     status TEXT NOT NULL DEFAULT 'active',
     UNIQUE (owner, name)
   );
   CREATE TABLE merges (
     id INTEGER PRIMARY KEY,
     repository_id INTEGER NOT NULL REFERENCES repositories(id) ON DELETE CASCADE,
     number INTEGER NOT NULL,
     url TEXT NOT NULL,
     before TEXT NOT NULL,
     landed TEXT NOT NULL,
     basis TEXT NOT NULL CHECK (basis IN ('merge-commit', 'squash', 'rebase', 'submitted-patch')),
     merged_at TEXT,
     UNIQUE (repository_id, number)
   );`,
  graphMigration,
];

export interface Store extends CatalogSource {
  /** Revision-pinned source graph snapshots. */
  graph: GraphStore;
  close(): void;
}

export function openStore(path: string = defaultDatabasePath, seed: RepositoryRecord[] = defaultCatalog): Store {
  if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true });
  const db = new DatabaseSync(path);
  db.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON;');
  migrate(db);
  seedCatalog(db, seed);

  const selectRepositories = db.prepare(
    'SELECT id, owner, name, default_branch, status FROM repositories ORDER BY owner, name',
  );
  const selectMerges = db.prepare(
    'SELECT number, url, before, landed, basis, merged_at FROM merges WHERE repository_id = ? ORDER BY number',
  );

  return {
    graph: createGraphStore(db),
    repositories: () =>
      selectRepositories.all().map((row) => ({
        owner: String(row.owner),
        name: String(row.name),
        defaultBranch: String(row.default_branch),
        status: String(row.status),
        merges: selectMerges.all(row.id as number).map((merge) => ({
          number: Number(merge.number),
          url: String(merge.url),
          before: String(merge.before),
          landed: String(merge.landed),
          basis: merge.basis as MergeBasis,
          ...(merge.merged_at ? { mergedAt: String(merge.merged_at) } : {}),
        })),
      })),
    close: () => db.close(),
  };
}

function migrate(db: DatabaseSync) {
  const current = Number(db.prepare('PRAGMA user_version').get()?.user_version ?? 0);
  for (let version = current; version < migrations.length; version += 1) {
    db.exec('BEGIN IMMEDIATE');
    try {
      db.exec(migrations[version]);
      db.exec(`PRAGMA user_version = ${version + 1}`);
      db.exec('COMMIT');
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
  }
}

function seedCatalog(db: DatabaseSync, catalog: RepositoryRecord[]) {
  const insertRepository = db.prepare(
    'INSERT OR IGNORE INTO repositories (owner, name, default_branch, status) VALUES (?, ?, ?, ?)',
  );
  const findId = db.prepare('SELECT id FROM repositories WHERE owner = ? AND name = ?');
  const insertMerge = db.prepare(
    'INSERT OR IGNORE INTO merges (repository_id, number, url, before, landed, basis, merged_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
  );
  db.exec('BEGIN IMMEDIATE');
  try {
    for (const repository of catalog) {
      insertRepository.run(repository.owner, repository.name, repository.defaultBranch, repository.status ?? 'active');
      const id = findId.get(repository.owner, repository.name)?.id as number;
      for (const merge of repository.merges) {
        insertMerge.run(id, merge.number, merge.url, merge.before, merge.landed, merge.basis ?? 'merge-commit', merge.mergedAt ?? null);
      }
    }
    db.exec('COMMIT');
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

export const schemaVersion = (path: string) => {
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    return Number(db.prepare('PRAGMA user_version').get()?.user_version);
  } finally {
    db.close();
  }
};
