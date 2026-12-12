import { randomUUID } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as delay } from 'node:timers/promises';
import { defaultDatabasePath } from '../config/index.ts';
import { type GraphStore, type PublishInput, createGraphStore, graphMigration } from '../indexing/index.ts';
import { type EmbeddingStore, createEmbeddingStore, embeddingMigration } from '../embeddings/index.ts';
import { type SieUsageStore, createSieUsageStore, sieUsageMigration } from '../sie/index.ts';
import type { VisitorCollections } from '../visitors/index.ts';
import type { CatalogSource, ImportStatus, IndexStatus, MergeBasis, MergeIndex, MergeRecord, RepositoryRecord } from '../repositories/index.ts';

export { defaultDatabasePath };

// The previous startup seeded these records with active status. An import sets the tracked branch and records a job.
const legacySeedRepositories = `FROM repositories
  WHERE status = 'active' AND branch IS NULL
  AND NOT EXISTS (SELECT 1 FROM import_jobs WHERE repository_id = repositories.id AND kind = 'import')`;

export const migrations = [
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
  `ALTER TABLE import_jobs ADD COLUMN kind TEXT NOT NULL DEFAULT 'import';
   ALTER TABLE import_jobs ADD COLUMN merge_number INTEGER;
   ALTER TABLE import_jobs ADD COLUMN outcome TEXT;
   ALTER TABLE import_jobs ADD COLUMN progress_done INTEGER NOT NULL DEFAULT 0;
   ALTER TABLE import_jobs ADD COLUMN progress_total INTEGER NOT NULL DEFAULT 0;
   CREATE INDEX import_jobs_merge ON import_jobs (repository_id, kind, merge_number);`,
  `ALTER TABLE repositories ADD COLUMN last_used_at INTEGER;`,
  `CREATE TABLE visitors (
     id TEXT PRIMARY KEY,
     created_at INTEGER NOT NULL
   );
   CREATE TABLE collection_entries (
     visitor_id TEXT NOT NULL REFERENCES visitors(id) ON DELETE CASCADE,
     repository_id INTEGER NOT NULL REFERENCES repositories(id) ON DELETE CASCADE,
     added_at INTEGER NOT NULL,
     PRIMARY KEY (visitor_id, repository_id)
   );
   CREATE INDEX collection_entries_repository ON collection_entries (repository_id);`,
  `ALTER TABLE visitors ADD COLUMN active_at INTEGER;`,
  sieUsageMigration,
  embeddingMigration,
  `DELETE FROM graph_snapshots WHERE repository IN (SELECT owner || '/' || name ${legacySeedRepositories});
   DELETE FROM embedding_units WHERE repository IN (SELECT owner || '/' || name ${legacySeedRepositories});
   DELETE FROM embedding_progress WHERE repository IN (SELECT owner || '/' || name ${legacySeedRepositories});
   DELETE FROM repositories WHERE id IN (SELECT id ${legacySeedRepositories});`,
  `ALTER TABLE repositories ADD COLUMN git_bytes INTEGER;
   ALTER TABLE repositories ADD COLUMN head_revision TEXT;`,
  `ALTER TABLE import_jobs ADD COLUMN visitor_id TEXT;
   ALTER TABLE import_jobs ADD COLUMN claimed_at INTEGER;`,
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
  /** Visitor who asked for the import; jobs are shared fairly between visitors. */
  visitorId?: string;
  /** Earliest time the job may start; defaults to the enqueue time. */
  runAfter?: number;
  /** Shown with the queued repository, for example while waiting for the GitHub API budget. */
  reason?: string;
}

/** Limits that keep one visitor from holding every worker. */
export interface ClaimOptions {
  /** Most jobs of this kind one visitor may have running at once; 0 or unset means no limit. */
  perVisitor?: number;
}

interface QueuedRow {
  id: number;
  visitor: string;
  runAfter: number;
}

/**
 * Orders waiting jobs round-robin across visitors: the visitor served longest ago goes first, and each visitor's own
 * jobs keep their order. A visitor at its running limit is passed over; jobs nobody asked for have no limit.
 */
export function fairOrder(
  rows: readonly QueuedRow[],
  lastServed: ReadonlyMap<string, number>,
  running: ReadonlyMap<string, number>,
  perVisitor = 0,
): number[] {
  const byVisitor = new Map<string, QueuedRow[]>();
  for (const row of [...rows].sort((a, b) => a.runAfter - b.runAfter || a.id - b.id)) {
    (byVisitor.get(row.visitor) ?? byVisitor.set(row.visitor, []).get(row.visitor)!).push(row);
  }
  const served = new Map(lastServed);
  const busy = new Map(running);
  const order: number[] = [];
  let tick = Math.max(0, ...served.values()) + 1;
  for (;;) {
    let pick: string | undefined;
    for (const [visitor, queue] of byVisitor) {
      if (!queue.length || (perVisitor > 0 && visitor !== '' && (busy.get(visitor) ?? 0) >= perVisitor)) continue;
      const rank = served.get(visitor) ?? -1;
      const best = pick === undefined ? undefined : (served.get(pick) ?? -1);
      const head = queue[0];
      const bestHead = pick === undefined ? undefined : byVisitor.get(pick)![0];
      if (best === undefined || rank < best || (rank === best && (head.runAfter - bestHead!.runAfter || head.id - bestHead!.id) < 0)) pick = visitor;
    }
    if (pick === undefined) return order;
    order.push(byVisitor.get(pick)!.shift()!.id);
    served.set(pick, tick++);
    busy.set(pick, (busy.get(pick) ?? 0) + 1);
  }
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

/** A claimed indexing job for one merge. Every later write must present its attempt token. */
export interface IndexJob {
  id: number;
  repositoryId: number;
  owner: string;
  name: string;
  number: number;
  before: string;
  landed: string;
  attempt: number;
  maxAttempts: number;
  token: string;
}

type JobLease = Pick<ImportJob, 'id' | 'token'>;

export const defaultIndexAttempts = 3;
const indexStalled = 'Indexing stopped responding too many times.';

export interface JobState {
  status: 'queued' | 'running' | 'done' | 'failed';
  attempts: number;
  failureReason?: string;
}

export interface Store extends CatalogSource, VisitorCollections {
  /** Number of stored visitors. */
  visitorCount(): number;
  /** Revision-pinned source graph snapshots. */
  graph: GraphStore;
  /** Per-day record of calls to the hosted models. */
  sieUsage: SieUsageStore;
  /** Vectors of embedded code, kept by content hash. */
  embeddings: EmbeddingStore;
  close(): void;
  /** Stores the repository as queued and adds one import job unless one is already pending. */
  enqueueImport(request: ImportRequest, now: number): { repositoryId: number; jobId: number; created: boolean };
  /** Leases the next due job; a job whose lease expired is taken over with a new token. */
  claimJob(now: number, leaseMs: number, options?: ClaimOptions): ImportJob | undefined;
  /** Place of the repository's waiting import in the fair order, starting at 1; undefined when none is waiting. */
  queuePosition(owner: string, name: string, now: number): number | undefined;
  extendLease(job: JobLease, now: number, leaseMs: number): boolean;
  completeJob(job: JobLease): boolean;
  retryJob(job: JobLease, reason: string, runAfter: number): boolean;
  failJob(job: JobLease, reason: string): boolean;
  /** Returns a leased job to the queue without consuming an attempt. */
  releaseJob(job: JobLease, runAfter: number): boolean;
  /** Commits related import writes together only while the attempt owns its lease. */
  writeImport(job: ImportJob, write: () => void): boolean;
  /** Publishes the imported merge and its index job together; undefined if the lease was lost. */
  publishImportedMerge(job: ImportJob, merge: MergeRecord, now: number): { created: boolean } | undefined;
  /** Queues indexing for an imported merge unless a job for it is pending or finished. */
  enqueueIndex(repositoryId: number, number: number, now: number, maxAttempts?: number): { jobId: number; created: boolean };
  /** Leases the next due indexing job; an expired lease is taken over with a new token. */
  claimIndexJob(now: number, leaseMs: number, options?: ClaimOptions): IndexJob | undefined;
  /** Records how far the claimed job has come; false when the attempt was superseded. */
  setIndexProgress(job: JobLease, done: number, total: number): boolean;
  /** Publishes the snapshots and finishes the job in one transaction; nothing is written when the attempt was superseded. */
  publishIndex(job: JobLease, snapshots: PublishInput[], outcome: 'indexed' | 'partial'): boolean;
  jobState(jobId: number): JobState | undefined;
  setRepositoryStatus(repositoryId: number, status: ImportStatus, reason?: string): void;
  mergeStatuses(repositoryId: number): Map<number, ImportStatus>;
  importCursor(repositoryId: number, branch: string): ImportCursor | undefined;
  saveImportCursor(repositoryId: number, branch: string, cursor: ImportCursor): void;
  /** Earliest merge time among merges that are not yet imported, if any. */
  earliestUnfinished(repositoryId: number): string | undefined;
  /** Records that the repository was just used, for least-recently-used eviction. */
  touchRepository(owner: string, name: string, now: number): void;
  /** The least recently used repository without a queued or running job, other than the excluded one. */
  evictionCandidate(exclude?: { owner: string; name: string }): { owner: string; name: string } | undefined;
  /** Records the default branch learned after the import was queued, and points a job without a branch at it. */
  setDefaultBranch(job: Pick<ImportJob, 'id' | 'repositoryId'>, defaultBranch: string): void;
  /** Deletes a repository with its merges, jobs, cursors and graph snapshots. */
  removeRepository(owner: string, name: string): void;
  /** Records the fetched tip of the tracked branch and makes the repository browsable. */
  setBrowsable(repositoryId: number, headRevision: string): void;
  /** True when the repository's branch tip is known. */
  hasHead(repositoryId: number): boolean;
  /** Records the size of a repository's Git data, measured after a fetch. */
  setGitBytes(repositoryId: number, bytes: number): void;
  /** Bytes of Git data tracked across every repository; repositories not yet measured count as zero. */
  gitBytes(): number;
  /** Tracked Git data size of one repository. */
  repositoryGitBytes(owner: string, name: string): number;
  /** Repositories whose Git data size has never been recorded. */
  unmeasuredRepositories(): { id: number; owner: string; name: string }[];
  /** Inserts a merge; an existing ready or partial merge is never changed. */
  saveMerge(repositoryId: number, merge: MergeRecord): void;
}

export function openStore(path: string = defaultDatabasePath, seed: RepositoryRecord[] = []): Store {
  if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true });
  const db = new DatabaseSync(path, { timeout: 500 });
  try {
    db.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON;');
    migrate(db);
    if (seed.length) seedCatalog(db, seed);
  } catch (error) {
    db.close();
    throw error;
  }

  const graph = createGraphStore(db);
  const embeddings = createEmbeddingStore(db);
  const selectRepositories = db.prepare(
    'SELECT id, owner, name, default_branch, branch, status, failure_reason, head_revision FROM repositories ORDER BY owner, name',
  );
  const selectMerges = db.prepare(
    'SELECT number, url, before, landed, basis, merged_at, title, author, status, reason, label FROM merges WHERE repository_id = ? ORDER BY number',
  );

  const selectIndexJobs = db.prepare(
    `SELECT merge_number, status, outcome, failure_reason, progress_done, progress_total
     FROM import_jobs WHERE repository_id = ? AND kind = 'index' ORDER BY id`,
  );
  const indexOf = (row: Record<string, unknown>): MergeIndex => {
    const progress = { done: Number(row.progress_done), total: Number(row.progress_total) };
    const reason = row.failure_reason ? String(row.failure_reason) : undefined;
    switch (row.status) {
      case 'running':
        return { status: 'indexing', progress };
      case 'done':
        return { status: (row.outcome === 'partial' ? 'partial' : 'indexed') as IndexStatus, ...(reason ? { reason } : {}) };
      case 'failed':
        return { status: 'failed', ...(reason ? { reason } : {}) };
      default:
        return { status: 'inventory-ready' };
    }
  };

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
  const withIndex = (repositoryId: number, merges: Record<string, unknown>[]) => {
    const latest = new Map<number, MergeIndex>();
    for (const job of selectIndexJobs.all(repositoryId)) latest.set(Number(job.merge_number), indexOf(job));
    return merges.map((merge) => [merge, latest.get(Number(merge.number))] as const);
  };
  const owned = "id = ? AND status = 'running' AND attempt_token = ?";

  const ownsJob = (job: JobLease) => Boolean(db.prepare(`SELECT id FROM import_jobs WHERE ${owned}`).get(job.id, job.token));
  const enqueueIndex = (repositoryId: number, number: number, now: number, maxAttempts = defaultIndexAttempts, visitorId: string | null = null) => {
    const known = db
      .prepare(
        `SELECT id FROM import_jobs WHERE repository_id = ? AND kind = 'index' AND merge_number = ?
         AND status IN ('queued', 'running', 'done') ORDER BY id LIMIT 1`,
      )
      .get(repositoryId, number);
    if (known) return { jobId: Number(known.id), created: false };
    const inserted = db
      .prepare(
        `INSERT INTO import_jobs (repository_id, branch, merge_limit, status, max_attempts, run_after, kind, merge_number, visitor_id)
         VALUES (?, '', 0, 'queued', ?, ?, 'index', ?, ?)`,
      )
      .run(repositoryId, maxAttempts, now, number, visitorId);
    return { jobId: Number(inserted.lastInsertRowid), created: true };
  };

  /** The next job of a kind to claim, fair across visitors; jobs whose lease expired are taken over first. */
  const nextFair = (kind: 'import' | 'index', now: number, perVisitor = 0): number | undefined => {
    const join = kind === 'index' ? 'JOIN merges m ON m.repository_id = j.repository_id AND m.number = j.merge_number' : '';
    const expired = db
      .prepare(`SELECT j.id FROM import_jobs j ${join} WHERE j.kind = ? AND j.status = 'running' AND j.lease_expires_at <= ? ORDER BY j.id LIMIT 1`)
      .get(kind, now);
    if (expired) return Number(expired.id);
    const rows = db
      .prepare(`SELECT j.id, COALESCE(j.visitor_id, '') AS visitor, j.run_after FROM import_jobs j ${join} WHERE j.kind = ? AND j.status = 'queued' AND j.run_after <= ?`)
      .all(kind, now)
      .map((row) => ({ id: Number(row.id), visitor: String(row.visitor), runAfter: Number(row.run_after) }));
    if (!rows.length) return undefined;
    const { served, running } = visitorLoad(kind, now);
    return fairOrder(rows, served, running, perVisitor)[0];
  };
  const visitorLoad = (kind: 'import' | 'index', now: number) => {
    const served = new Map<string, number>();
    const running = new Map<string, number>();
    for (const row of db
      .prepare(
        `SELECT COALESCE(visitor_id, '') AS visitor, MAX(claimed_at) AS served,
           SUM(CASE WHEN status = 'running' AND lease_expires_at > ? THEN 1 ELSE 0 END) AS running
         FROM import_jobs WHERE kind = ? AND claimed_at IS NOT NULL GROUP BY COALESCE(visitor_id, '')`,
      )
      .all(now, kind)) {
      served.set(String(row.visitor), Number(row.served));
      running.set(String(row.visitor), Number(row.running));
    }
    return { served, running };
  };

  const store: Store = {
    graph,
    sieUsage: createSieUsageStore(db),
    embeddings,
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
      return selectRepositories.all().map((row) => {
        const merges = withIndex(row.id as number, selectMerges.all(row.id as number));
        const settled = merges.filter(([merge]) => ['ready', 'partial', 'failed'].includes(String(merge.status))).length;
        return {
        owner: String(row.owner),
        name: String(row.name),
        defaultBranch: String(row.default_branch),
        status: String(row.status),
        ...(row.branch ? { branch: String(row.branch) } : {}),
        ...(row.failure_reason ? { failureReason: String(row.failure_reason) } : {}),
        ...(row.head_revision ? { headRevision: String(row.head_revision) } : {}),
        ...(merges.length ? { mergeProgress: { done: settled, total: merges.length } } : {}),
        ...(olderRepositories.has(Number(row.id)) ? { olderAvailable: true } : {}),
        merges: merges.map(([merge, index]) => ({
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
          ...(index ? { index } : {}),
        })),
        };
      });
    },
    close: () => db.close(),

    pruneVisitors: (now, maxAgeMs) =>
      db
        .prepare(
          `DELETE FROM visitors WHERE COALESCE(active_at, created_at) <= ?
           AND NOT EXISTS (SELECT 1 FROM collection_entries e WHERE e.visitor_id = visitors.id)`,
        )
        .run(now - maxAgeMs).changes as number,

    visitorCount: () => Number(db.prepare('SELECT COUNT(*) AS total FROM visitors').get()?.total ?? 0),

    members: (visitorId) =>
      new Set(
        db
          .prepare(
            `SELECT r.owner, r.name FROM collection_entries e JOIN repositories r ON r.id = e.repository_id WHERE e.visitor_id = ?`,
          )
          .all(visitorId)
          .map((row) => `${row.owner}/${row.name}`),
      ),

    add: (visitorId, owner, name) =>
      transaction(() => {
        const now = Date.now();
        const repository = db.prepare('SELECT id FROM repositories WHERE owner = ? AND name = ?').get(owner, name);
        if (!repository) return false;
        db.prepare('INSERT OR IGNORE INTO visitors (id, created_at, active_at) VALUES (?, ?, ?)').run(visitorId, now, now);
        db.prepare('UPDATE visitors SET active_at = ? WHERE id = ?').run(now, visitorId);
        db.prepare('INSERT OR IGNORE INTO collection_entries (visitor_id, repository_id, added_at) VALUES (?, ?, ?)').run(visitorId, repository.id, now);
        return true;
      }),

    remove: (visitorId, owner, name) =>
      transaction(() => {
        const removed =
          db
            .prepare(
              `DELETE FROM collection_entries WHERE visitor_id = ?
               AND repository_id = (SELECT id FROM repositories WHERE owner = ? AND name = ?)`,
            )
            .run(visitorId, owner, name).changes > 0;
        if (removed) db.prepare('UPDATE visitors SET active_at = ? WHERE id = ?').run(Date.now(), visitorId);
        return removed;
      }),

    enqueueImport: (request, now) =>
      transaction(() => {
        const branch = request.branch ?? request.defaultBranch;
        db.prepare(
          `INSERT INTO repositories (owner, name, default_branch, branch, status) VALUES (?, ?, ?, ?, 'queued')
           ON CONFLICT (owner, name) DO UPDATE SET default_branch = excluded.default_branch, branch = excluded.branch`,
        ).run(request.owner, request.name, request.defaultBranch, branch);
        db.prepare('UPDATE repositories SET last_used_at = ? WHERE owner = ? AND name = ?').run(now, request.owner, request.name);
        const repositoryId = Number(
          db.prepare('SELECT id FROM repositories WHERE owner = ? AND name = ?').get(request.owner, request.name)?.id,
        );
        const pending = db
          .prepare("SELECT id FROM import_jobs WHERE repository_id = ? AND kind = 'import' AND status IN ('queued', 'running') ORDER BY id LIMIT 1")
          .get(repositoryId);
        if (pending) return { repositoryId, jobId: Number(pending.id), created: false };
        db.prepare("UPDATE repositories SET status = 'queued', failure_reason = ? WHERE id = ?").run(request.reason ?? null, repositoryId);
        const inserted = db
          .prepare(
            `INSERT INTO import_jobs (repository_id, branch, merge_limit, status, max_attempts, run_after, mode, visitor_id)
             VALUES (?, ?, ?, 'queued', ?, ?, ?, ?)`,
          )
          .run(repositoryId, branch, request.limit ?? defaultMergeLimit, request.maxAttempts ?? defaultMaxAttempts, request.runAfter ?? now, request.mode ?? 'refresh', request.visitorId ?? null);
        return { repositoryId, jobId: Number(inserted.lastInsertRowid), created: true };
      }),

    claimJob: (now, leaseMs, options = {}) =>
      transaction(() => {
        const exhausted = db
          .prepare(
            "SELECT id, repository_id FROM import_jobs WHERE kind = 'import' AND status = 'running' AND lease_expires_at <= ? AND attempts >= max_attempts",
          )
          .all(now);
        for (const row of exhausted) {
          const reason = 'The import stopped responding too many times.';
          db.prepare("UPDATE import_jobs SET status = 'failed', failure_reason = ?, attempt_token = NULL WHERE id = ?").run(reason, row.id as number);
          db.prepare("UPDATE repositories SET status = 'failed', failure_reason = ? WHERE id = ?").run(reason, row.repository_id as number);
        }
        const next = nextFair('import', now, options.perVisitor);
        if (next === undefined) return undefined;
        const row = db.prepare('SELECT j.*, r.owner, r.name FROM import_jobs j JOIN repositories r ON r.id = j.repository_id WHERE j.id = ?').get(next)!;
        const token = randomUUID();
        db.prepare(
          "UPDATE import_jobs SET status = 'running', attempts = attempts + 1, attempt_token = ?, lease_expires_at = ?, claimed_at = ? WHERE id = ?",
        ).run(token, now + leaseMs, now, row.id as number);
        db.prepare("UPDATE repositories SET status = CASE WHEN head_revision IS NULL THEN 'importing' ELSE 'browsable' END WHERE id = ?").run(
          row.repository_id as number,
        );
        return toJob(row, token);
      }),

    queuePosition: (owner, name, now) => {
      const mine = db
        .prepare(
          `SELECT j.id FROM import_jobs j JOIN repositories r ON r.id = j.repository_id
           WHERE r.owner = ? AND r.name = ? AND j.kind = 'import' AND j.status = 'queued' ORDER BY j.id LIMIT 1`,
        )
        .get(owner, name);
      if (!mine) return undefined;
      const rows = db
        .prepare("SELECT id, COALESCE(visitor_id, '') AS visitor, run_after FROM import_jobs WHERE kind = 'import' AND status = 'queued'")
        .all()
        .map((row) => ({ id: Number(row.id), visitor: String(row.visitor), runAfter: Math.max(now, Number(row.run_after)) }));
      const { served } = visitorLoad('import', now);
      const index = fairOrder(rows, served, new Map()).indexOf(Number(mine.id));
      return index < 0 ? undefined : index + 1;
    },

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

    releaseJob: (job, runAfter) =>
      transaction(() => {
        const released = db.prepare(
          `UPDATE import_jobs SET status = 'queued', run_after = ?, attempts = attempts - 1,
           attempt_token = NULL, lease_expires_at = NULL WHERE ${owned} RETURNING kind, repository_id`,
        ).get(runAfter, job.id, job.token);
        if (released?.kind === 'import') store.setRepositoryStatus(Number(released.repository_id), 'queued');
        return Boolean(released);
      }),

    writeImport: (job, write) =>
      transaction(() => {
        if (!ownsJob(job)) return false;
        write();
        return true;
      }),

    publishImportedMerge: (job, merge, now) =>
      transaction(() => {
        if (!ownsJob(job)) return undefined;
        store.saveMerge(job.repositoryId, merge);
        const visitor = db.prepare('SELECT visitor_id FROM import_jobs WHERE id = ?').get(job.id)?.visitor_id;
        return enqueueIndex(job.repositoryId, merge.number, now, defaultIndexAttempts, visitor ? String(visitor) : null);
      }),

    enqueueIndex: (repositoryId, number, now, maxAttempts) =>
      transaction(() => enqueueIndex(repositoryId, number, now, maxAttempts)),

    claimIndexJob: (now, leaseMs, options = {}) =>
      transaction(() => {
        db.prepare(
          `UPDATE import_jobs SET status = 'failed', failure_reason = ?, attempt_token = NULL, lease_expires_at = NULL
           WHERE kind = 'index' AND status = 'running' AND lease_expires_at <= ? AND attempts >= max_attempts`,
        ).run(indexStalled, now);
        const next = nextFair('index', now, options.perVisitor);
        if (next === undefined) return undefined;
        const row = db
          .prepare(
            `SELECT j.*, r.owner, r.name, m.before, m.landed FROM import_jobs j
             JOIN repositories r ON r.id = j.repository_id
             JOIN merges m ON m.repository_id = j.repository_id AND m.number = j.merge_number
             WHERE j.id = ?`,
          )
          .get(next)!;
        const token = randomUUID();
        db.prepare(
          "UPDATE import_jobs SET status = 'running', attempts = attempts + 1, attempt_token = ?, lease_expires_at = ?, claimed_at = ?, progress_done = 0, progress_total = 0 WHERE id = ?",
        ).run(token, now + leaseMs, now, row.id as number);
        return {
          id: Number(row.id),
          repositoryId: Number(row.repository_id),
          owner: String(row.owner),
          name: String(row.name),
          number: Number(row.merge_number),
          before: String(row.before),
          landed: String(row.landed),
          attempt: Number(row.attempts) + 1,
          maxAttempts: Number(row.max_attempts),
          token,
        };
      }),

    setIndexProgress: (job, done, total) =>
      db.prepare(`UPDATE import_jobs SET progress_done = ?, progress_total = ? WHERE ${owned}`).run(done, total, job.id, job.token).changes > 0,

    publishIndex: (job, snapshots, outcome) =>
      transaction(() => {
        if (!ownsJob(job)) return false;
        for (const snapshot of snapshots) graph.publishSnapshot(snapshot);
        db.prepare(
          `UPDATE import_jobs SET status = 'done', outcome = ?, failure_reason = NULL, progress_done = progress_total,
           attempt_token = NULL, lease_expires_at = NULL WHERE id = ?`,
        ).run(outcome, job.id);
        return true;
      }),

    jobState: (jobId) => {
      const row = db.prepare('SELECT status, attempts, failure_reason FROM import_jobs WHERE id = ?').get(jobId);
      if (!row) return undefined;
      return {
        status: row.status as JobState['status'],
        attempts: Number(row.attempts),
        ...(row.failure_reason ? { failureReason: String(row.failure_reason) } : {}),
      };
    },

    setDefaultBranch: (job, defaultBranch) =>
      transaction(() => {
        db.prepare("UPDATE repositories SET default_branch = ?, branch = CASE WHEN COALESCE(branch, '') = '' THEN ? ELSE branch END WHERE id = ?").run(
          defaultBranch,
          defaultBranch,
          job.repositoryId,
        );
        db.prepare("UPDATE import_jobs SET branch = ? WHERE id = ? AND branch = ''").run(defaultBranch, job.id);
      }),

    touchRepository: (owner, name, now) => {
      db.prepare('UPDATE repositories SET last_used_at = ? WHERE owner = ? AND name = ?').run(now, owner, name);
    },

    evictionCandidate: (exclude) => {
      const row = db
        .prepare(
          `SELECT owner, name FROM repositories r
           WHERE NOT (owner = ? AND name = ?)
             AND NOT EXISTS (SELECT 1 FROM import_jobs j WHERE j.repository_id = r.id AND j.status IN ('queued', 'running'))
           ORDER BY COALESCE(last_used_at, 0), id LIMIT 1`,
        )
        .get(exclude?.owner ?? '', exclude?.name ?? '');
      return row ? { owner: String(row.owner), name: String(row.name) } : undefined;
    },

    removeRepository: (owner, name) =>
      transaction(() => {
        db.prepare('DELETE FROM graph_snapshots WHERE repository = ?').run(`${owner}/${name}`);
        embeddings.removeRepository(`${owner}/${name}`);
        db.prepare('DELETE FROM repositories WHERE owner = ? AND name = ?').run(owner, name);
      }),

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

    setBrowsable: (repositoryId, headRevision) => {
      db.prepare("UPDATE repositories SET head_revision = ?, status = 'browsable', failure_reason = NULL WHERE id = ?").run(headRevision, repositoryId);
    },

    hasHead: (repositoryId) => Boolean(db.prepare('SELECT 1 FROM repositories WHERE id = ? AND head_revision IS NOT NULL').get(repositoryId)),

    setGitBytes: (repositoryId, bytes) => {
      db.prepare('UPDATE repositories SET git_bytes = ? WHERE id = ?').run(Math.max(0, Math.round(bytes)), repositoryId);
    },

    gitBytes: () => Number(db.prepare('SELECT COALESCE(SUM(git_bytes), 0) AS total FROM repositories').get()?.total ?? 0),

    repositoryGitBytes: (owner, name) =>
      Number(db.prepare('SELECT COALESCE(git_bytes, 0) AS bytes FROM repositories WHERE owner = ? AND name = ?').get(owner, name)?.bytes ?? 0),

    unmeasuredRepositories: () =>
      db
        .prepare('SELECT id, owner, name FROM repositories WHERE git_bytes IS NULL ORDER BY id')
        .all()
        .map((row) => ({ id: Number(row.id), owner: String(row.owner), name: String(row.name) })),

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
  return store;
}

export function isStoreBusy(error: unknown): boolean {
  if (!(error instanceof Error) || !('code' in error) || error.code !== 'ERR_SQLITE_ERROR') return false;
  if (!('errcode' in error) || typeof error.errcode !== 'number') return false;
  // SQLite puts the primary result code in the low byte, including for extended BUSY and LOCKED codes.
  const code = error.errcode & 0xff;
  return code === 5 || code === 6;
}

/** Tries to return a job while its lease is still valid after SQLite contention. */
export async function releaseLockedJob(store: Store, job: JobLease, runAfter: number, leaseMs: number): Promise<void> {
  const deadline = performance.now() + leaseMs;
  do {
    try {
      store.releaseJob(job, runAfter);
      return;
    } catch (error) {
      if (!isStoreBusy(error)) throw error;
    }
    const remaining = deadline - performance.now();
    if (remaining > 0) await delay(Math.min(remaining, 500));
  } while (performance.now() < deadline);
}

function migrate(db: DatabaseSync) {
  const versionStatement = db.prepare('PRAGMA user_version');
  const current = () => Number(versionStatement.get()?.user_version ?? 0);
  if (current() >= migrations.length) return;
  db.exec('BEGIN IMMEDIATE');
  try {
    // A second process may have migrated while we waited for the write lock.
    for (let version = current(); version < migrations.length; version += 1) {
      db.exec(migrations[version]);
      db.exec(`PRAGMA user_version = ${version + 1}`);
    }
    db.exec('COMMIT');
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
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
