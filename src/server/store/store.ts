import { randomUUID } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { createGraphStore, graphMigration, type GraphStore } from '../graph/graph-store.ts';
import {
  defaultCatalog,
  type CatalogSource,
  type ImportStatus,
  type MergeBasis,
  type MergeRecord,
  type RepositoryRecord,
} from '../merges/catalog.ts';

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
  `ALTER TABLE repositories ADD COLUMN branch TEXT;
   ALTER TABLE repositories ADD COLUMN failure_reason TEXT;
   CREATE TABLE merges_next (
     id INTEGER PRIMARY KEY,
     repository_id INTEGER NOT NULL REFERENCES repositories(id) ON DELETE CASCADE,
     number INTEGER NOT NULL,
     url TEXT NOT NULL,
     before TEXT NOT NULL,
     landed TEXT NOT NULL,
     basis TEXT CHECK (basis IN ('merge-commit', 'squash', 'rebase', 'submitted-patch')),
     merged_at TEXT,
     status TEXT NOT NULL DEFAULT 'ready' CHECK (status IN ('queued', 'importing', 'ready', 'partial', 'failed')),
     reason TEXT,
     label TEXT,
     UNIQUE (repository_id, number)
   );
   INSERT INTO merges_next (id, repository_id, number, url, before, landed, basis, merged_at)
     SELECT id, repository_id, number, url, before, landed, basis, merged_at FROM merges;
   DROP TABLE merges;
   ALTER TABLE merges_next RENAME TO merges;
   CREATE TABLE import_jobs (
     id INTEGER PRIMARY KEY,
     repository_id INTEGER NOT NULL REFERENCES repositories(id) ON DELETE CASCADE,
     branch TEXT NOT NULL,
     merge_limit INTEGER NOT NULL,
     status TEXT NOT NULL CHECK (status IN ('queued', 'running', 'done', 'failed')),
     attempts INTEGER NOT NULL DEFAULT 0,
     max_attempts INTEGER NOT NULL,
     run_after INTEGER NOT NULL,
     lease_expires_at INTEGER,
     attempt_token TEXT,
     failure_reason TEXT
   );
   CREATE INDEX import_jobs_due ON import_jobs (status, run_after);`,
  graphMigration,
  `ALTER TABLE merges ADD COLUMN title TEXT;
   ALTER TABLE merges ADD COLUMN author TEXT;
   ALTER TABLE import_jobs ADD COLUMN mode TEXT NOT NULL DEFAULT 'refresh';
   CREATE TABLE import_cursors (
     repository_id INTEGER NOT NULL REFERENCES repositories(id) ON DELETE CASCADE,
     branch TEXT NOT NULL,
     oldest_merged_at TEXT,
     oldest_number INTEGER,
     newest_merged_at TEXT,
     newest_number INTEGER,
     exhausted INTEGER NOT NULL DEFAULT 0,
     PRIMARY KEY (repository_id, branch)
   );`,
];

export const defaultMergeLimit = 30;
export const defaultMaxAttempts = 3;

/** `refresh` pulls merges newer than those known; `older` fetches the next page of older merges. */
export type ImportMode = 'refresh' | 'older';

/** Position of the imported window of merged pull requests for one repository branch. */
export interface ImportCursor {
  oldest?: { mergedAt: string; number: number };
  newest?: { mergedAt: string; number: number };
  /** True once no older merged pull request is left to import. */
  exhausted: boolean;
}

export interface ImportRequest {
  owner: string;
  name: string;
  defaultBranch: string;
  /** Branch to track; defaults to the default branch. */
  branch?: string;
  limit?: number;
  maxAttempts?: number;
  mode?: ImportMode;
}

/** A claimed job. Every later write must present its attempt token. */
export interface ImportJob {
  id: number;
  repositoryId: number;
  owner: string;
  name: string;
  branch: string;
  limit: number;
  mode: ImportMode;
  attempt: number;
  maxAttempts: number;
  token: string;
}

export interface JobState {
  status: 'queued' | 'running' | 'done' | 'failed';
  attempts: number;
  failureReason?: string;
}

export interface Store extends CatalogSource {
  /** Revision-pinned source graph snapshots. */
  graph: GraphStore;
  close(): void;
  /** Stores the repository as queued and adds one import job unless one is already pending. */
  enqueueImport(request: ImportRequest, now: number): { repositoryId: number; jobId: number; created: boolean };
  /** Leases the next due job; a job whose lease expired is taken over with a new token. */
  claimJob(now: number, leaseMs: number): ImportJob | undefined;
  extendLease(job: ImportJob, now: number, leaseMs: number): boolean;
  completeJob(job: ImportJob): boolean;
  retryJob(job: ImportJob, reason: string, runAfter: number): boolean;
  failJob(job: ImportJob, reason: string): boolean;
  jobState(jobId: number): JobState | undefined;
  setRepositoryStatus(repositoryId: number, status: ImportStatus, reason?: string): void;
  mergeStatuses(repositoryId: number): Map<number, ImportStatus>;
  importCursor(repositoryId: number, branch: string): ImportCursor | undefined;
  saveImportCursor(repositoryId: number, branch: string, cursor: ImportCursor): void;
  /** Earliest merge time among merges that are not yet imported, if any. */
  earliestUnfinished(repositoryId: number): string | undefined;
  /** Inserts a merge; an existing ready or partial merge is never changed. */
  saveMerge(repositoryId: number, merge: MergeRecord): void;
}

export function openStore(path: string = defaultDatabasePath, seed: RepositoryRecord[] = defaultCatalog): Store {
  if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true });
  const db = new DatabaseSync(path);
  db.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON;');
  migrate(db);
  seedCatalog(db, seed);

  const selectRepositories = db.prepare(
    'SELECT id, owner, name, default_branch, branch, status, failure_reason FROM repositories ORDER BY owner, name',
  );
  const selectMerges = db.prepare(
    'SELECT number, url, before, landed, basis, merged_at, title, author, status, reason, label FROM merges WHERE repository_id = ? ORDER BY number',
  );

  const transaction = <T>(work: () => T): T => {
    db.exec('BEGIN IMMEDIATE');
    try {
      const result = work();
      db.exec('COMMIT');
      return result;
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
  };
  const toJob = (row: Record<string, unknown>, token: string): ImportJob => ({
    id: Number(row.id),
    repositoryId: Number(row.repository_id),
    owner: String(row.owner),
    name: String(row.name),
    branch: String(row.branch),
    limit: Number(row.merge_limit),
    mode: row.mode === 'older' ? 'older' : 'refresh',
    attempt: Number(row.attempts) + 1,
    maxAttempts: Number(row.max_attempts),
    token,
  });
  const owned = "id = ? AND status = 'running' AND attempt_token = ?";

  return {
    graph: createGraphStore(db),
    repositories: () => {
      const olderRepositories = new Set(
        db
          .prepare(
            `SELECT r.id FROM repositories r JOIN import_cursors c
               ON c.repository_id = r.id AND c.branch = COALESCE(r.branch, r.default_branch)
             WHERE c.exhausted = 0`,
          )
          .all()
          .map((row) => Number(row.id)),
      );
      return selectRepositories.all().map((row) => ({
        owner: String(row.owner),
        name: String(row.name),
        defaultBranch: String(row.default_branch),
        status: String(row.status),
        ...(row.branch ? { branch: String(row.branch) } : {}),
        ...(row.failure_reason ? { failureReason: String(row.failure_reason) } : {}),
        ...(olderRepositories.has(Number(row.id)) ? { olderAvailable: true } : {}),
        merges: selectMerges.all(row.id as number).map((merge) => ({
          number: Number(merge.number),
          url: String(merge.url),
          before: String(merge.before),
          landed: String(merge.landed),
          ...(merge.basis ? { basis: merge.basis as MergeBasis } : {}),
          ...(merge.merged_at ? { mergedAt: String(merge.merged_at) } : {}),
          ...(merge.title ? { title: String(merge.title) } : {}),
          ...(merge.author ? { author: String(merge.author) } : {}),
          status: merge.status as ImportStatus,
          ...(merge.reason ? { reason: String(merge.reason) } : {}),
          ...(merge.label ? { label: String(merge.label) } : {}),
        })),
      }));
    },
    close: () => db.close(),

    enqueueImport: (request, now) =>
      transaction(() => {
        const branch = request.branch ?? request.defaultBranch;
        db.prepare(
          `INSERT INTO repositories (owner, name, default_branch, branch, status) VALUES (?, ?, ?, ?, 'queued')
           ON CONFLICT (owner, name) DO UPDATE SET default_branch = excluded.default_branch, branch = excluded.branch`,
        ).run(request.owner, request.name, request.defaultBranch, branch);
        const repositoryId = Number(
          db.prepare('SELECT id FROM repositories WHERE owner = ? AND name = ?').get(request.owner, request.name)?.id,
        );
        const pending = db
          .prepare("SELECT id FROM import_jobs WHERE repository_id = ? AND status IN ('queued', 'running') ORDER BY id LIMIT 1")
          .get(repositoryId);
        if (pending) return { repositoryId, jobId: Number(pending.id), created: false };
        db.prepare("UPDATE repositories SET status = 'queued', failure_reason = NULL WHERE id = ?").run(repositoryId);
        const inserted = db
          .prepare(
            `INSERT INTO import_jobs (repository_id, branch, merge_limit, status, max_attempts, run_after, mode)
             VALUES (?, ?, ?, 'queued', ?, ?, ?)`,
          )
          .run(repositoryId, branch, request.limit ?? defaultMergeLimit, request.maxAttempts ?? defaultMaxAttempts, now, request.mode ?? 'refresh');
        return { repositoryId, jobId: Number(inserted.lastInsertRowid), created: true };
      }),

    claimJob: (now, leaseMs) =>
      transaction(() => {
        const exhausted = db
          .prepare(
            "SELECT id, repository_id FROM import_jobs WHERE status = 'running' AND lease_expires_at <= ? AND attempts >= max_attempts",
          )
          .all(now);
        for (const row of exhausted) {
          const reason = 'The import stopped responding too many times.';
          db.prepare("UPDATE import_jobs SET status = 'failed', failure_reason = ?, attempt_token = NULL WHERE id = ?").run(reason, row.id as number);
          db.prepare("UPDATE repositories SET status = 'failed', failure_reason = ? WHERE id = ?").run(reason, row.repository_id as number);
        }
        const row = db
          .prepare(
            `SELECT j.*, r.owner, r.name FROM import_jobs j JOIN repositories r ON r.id = j.repository_id
             WHERE (j.status = 'queued' AND j.run_after <= ?) OR (j.status = 'running' AND j.lease_expires_at <= ?)
             ORDER BY j.run_after, j.id LIMIT 1`,
          )
          .get(now, now);
        if (!row) return undefined;
        const token = randomUUID();
        db.prepare("UPDATE import_jobs SET status = 'running', attempts = attempts + 1, attempt_token = ?, lease_expires_at = ? WHERE id = ?").run(
          token,
          now + leaseMs,
          row.id as number,
        );
        db.prepare("UPDATE repositories SET status = 'importing' WHERE id = ?").run(row.repository_id as number);
        return toJob(row, token);
      }),

    extendLease: (job, now, leaseMs) =>
      db.prepare(`UPDATE import_jobs SET lease_expires_at = ? WHERE ${owned}`).run(now + leaseMs, job.id, job.token).changes > 0,

    completeJob: (job) =>
      db.prepare(`UPDATE import_jobs SET status = 'done', attempt_token = NULL, lease_expires_at = NULL WHERE ${owned}`).run(job.id, job.token)
        .changes > 0,

    retryJob: (job, reason, runAfter) =>
      db
        .prepare(
          `UPDATE import_jobs SET status = 'queued', run_after = ?, failure_reason = ?, attempt_token = NULL, lease_expires_at = NULL WHERE ${owned}`,
        )
        .run(runAfter, reason, job.id, job.token).changes > 0,

    failJob: (job, reason) =>
      db
        .prepare(`UPDATE import_jobs SET status = 'failed', failure_reason = ?, attempt_token = NULL, lease_expires_at = NULL WHERE ${owned}`)
        .run(reason, job.id, job.token).changes > 0,

    jobState: (jobId) => {
      const row = db.prepare('SELECT status, attempts, failure_reason FROM import_jobs WHERE id = ?').get(jobId);
      if (!row) return undefined;
      return {
        status: row.status as JobState['status'],
        attempts: Number(row.attempts),
        ...(row.failure_reason ? { failureReason: String(row.failure_reason) } : {}),
      };
    },

    setRepositoryStatus: (repositoryId, status, reason) => {
      db.prepare('UPDATE repositories SET status = ?, failure_reason = ? WHERE id = ?').run(status, reason ?? null, repositoryId);
    },

    mergeStatuses: (repositoryId) =>
      new Map(
        db
          .prepare('SELECT number, status FROM merges WHERE repository_id = ?')
          .all(repositoryId)
          .map((row) => [Number(row.number), row.status as ImportStatus]),
      ),

    importCursor: (repositoryId, branch) => {
      const row = db.prepare('SELECT * FROM import_cursors WHERE repository_id = ? AND branch = ?').get(repositoryId, branch);
      if (!row) return undefined;
      const at = (mergedAt: unknown, number: unknown) =>
        mergedAt === null || number === null ? undefined : { mergedAt: String(mergedAt), number: Number(number) };
      const oldest = at(row.oldest_merged_at, row.oldest_number);
      const newest = at(row.newest_merged_at, row.newest_number);
      return { ...(oldest ? { oldest } : {}), ...(newest ? { newest } : {}), exhausted: row.exhausted === 1 };
    },

    saveImportCursor: (repositoryId, branch, cursor) => {
      db.prepare(
        `INSERT INTO import_cursors (repository_id, branch, oldest_merged_at, oldest_number, newest_merged_at, newest_number, exhausted)
         VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (repository_id, branch) DO UPDATE SET
           oldest_merged_at = excluded.oldest_merged_at, oldest_number = excluded.oldest_number,
           newest_merged_at = excluded.newest_merged_at, newest_number = excluded.newest_number, exhausted = excluded.exhausted`,
      ).run(
        repositoryId,
        branch,
        cursor.oldest?.mergedAt ?? null,
        cursor.oldest?.number ?? null,
        cursor.newest?.mergedAt ?? null,
        cursor.newest?.number ?? null,
        cursor.exhausted ? 1 : 0,
      );
    },

    earliestUnfinished: (repositoryId) => {
      const row = db
        .prepare(
          "SELECT MIN(merged_at) AS at FROM merges WHERE repository_id = ? AND merged_at IS NOT NULL AND status NOT IN ('ready', 'partial')",
        )
        .get(repositoryId);
      return row?.at ? String(row.at) : undefined;
    },

    saveMerge: (repositoryId, merge) => {
      db.prepare(
        `INSERT INTO merges (repository_id, number, url, before, landed, basis, merged_at, status, reason, label, title, author)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (repository_id, number) DO UPDATE SET
           url = excluded.url, before = excluded.before, landed = excluded.landed, basis = excluded.basis,
           merged_at = excluded.merged_at, status = excluded.status, reason = excluded.reason, label = excluded.label,
           title = COALESCE(excluded.title, merges.title), author = COALESCE(excluded.author, merges.author)
         WHERE merges.status NOT IN ('ready', 'partial')`,
      ).run(
        repositoryId,
        merge.number,
        merge.url,
        merge.before,
        merge.landed,
        merge.basis ?? null,
        merge.mergedAt ?? null,
        merge.status ?? 'ready',
        merge.reason ?? null,
        merge.label ?? null,
        merge.title ?? null,
        merge.author ?? null,
      );
    },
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
    'INSERT OR IGNORE INTO merges (repository_id, number, url, before, landed, basis, merged_at, title, author) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
  );
  db.exec('BEGIN IMMEDIATE');
  try {
    for (const repository of catalog) {
      insertRepository.run(repository.owner, repository.name, repository.defaultBranch, repository.status ?? 'active');
      const id = findId.get(repository.owner, repository.name)?.id as number;
      for (const merge of repository.merges) {
        insertMerge.run(id, merge.number, merge.url, merge.before, merge.landed, merge.basis ?? 'merge-commit', merge.mergedAt ?? null, merge.title ?? null, merge.author ?? null);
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
