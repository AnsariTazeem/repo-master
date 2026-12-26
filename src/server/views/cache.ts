import type { DatabaseSync } from 'node:sqlite';

export const viewCacheMigration = `
  CREATE TABLE merge_views (
    repository TEXT NOT NULL,
    merge_number INTEGER NOT NULL,
    before_revision TEXT NOT NULL,
    landed_revision TEXT NOT NULL,
    analysis_version INTEGER NOT NULL,
    body TEXT NOT NULL,
    bytes INTEGER NOT NULL,
    used_at INTEGER NOT NULL,
    PRIMARY KEY (repository, merge_number, before_revision, landed_revision, analysis_version)
  ) WITHOUT ROWID;
  CREATE INDEX merge_views_used ON merge_views (repository, used_at);
`;

/** Bumped when the analysis behind a view changes; older rows are then never read and age out. */
export const analysisVersion = 4;
/** Most bytes of cached views one repository may hold before its least recently used views are dropped. */
export const defaultViewCacheBytes = 16 * 1024 * 1024;

export interface ViewKey {
  repository: string;
  merge: number;
  before: string;
  landed: string;
}

export interface ViewCache {
  get(key: ViewKey, now?: number): string | undefined;
  /** Read without issuing the optional LRU touch when storage is constrained. */
  peek?(key:ViewKey):string|undefined;
  put(key: ViewKey, body: string, now?: number): void;
  /** Bytes of every cached view, for the disk budget. */
  bytes(): number;
  removeRepository(repository: string): void;
}

/** Computed views by merge revision. Merged revisions never change, so rows are replaced only by a new analysis version. */
export function createViewCache(db: DatabaseSync, capBytes = defaultViewCacheBytes): ViewCache {
  const select = db.prepare(
    `SELECT body FROM merge_views WHERE repository = ? AND merge_number = ? AND before_revision = ? AND landed_revision = ? AND analysis_version = ?`,
  );
  const touch = db.prepare(
    `UPDATE merge_views SET used_at = ? WHERE repository = ? AND merge_number = ? AND before_revision = ? AND landed_revision = ? AND analysis_version = ?`,
  );
  const upsert = db.prepare(
    `INSERT OR REPLACE INTO merge_views (repository, merge_number, before_revision, landed_revision, analysis_version, body, bytes, used_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  const total = db.prepare('SELECT COALESCE(SUM(bytes), 0) AS bytes FROM merge_views WHERE repository = ?');
  const oldest = db.prepare(
    `SELECT merge_number, before_revision, landed_revision, analysis_version, bytes FROM merge_views WHERE repository = ? ORDER BY used_at, merge_number LIMIT 1`,
  );
  const drop = db.prepare(
    `DELETE FROM merge_views WHERE repository = ? AND merge_number = ? AND before_revision = ? AND landed_revision = ? AND analysis_version = ?`,
  );
  const all = db.prepare('SELECT COALESCE(SUM(bytes), 0) AS bytes FROM merge_views');
  const remove = db.prepare('DELETE FROM merge_views WHERE repository = ?');
  const values = (key: ViewKey) => [key.repository, key.merge, key.before, key.landed, analysisVersion] as const;

  return {
    peek(key) {
      return (select.get(...values(key)) as {body:string}|undefined)?.body;
    },
    get(key, now = Date.now()) {
      const row = select.get(...values(key)) as { body: string } | undefined;
      if (!row) return undefined;
      touch.run(now, ...values(key));
      return row.body;
    },
    put(key, body, now = Date.now()) {
      const bytes = Buffer.byteLength(body);
      if (bytes > capBytes) return;
      upsert.run(...values(key), body, bytes, now);
      let used = Number(total.get(key.repository)?.bytes);
      while (used > capBytes) {
        const victim = oldest.get(key.repository) as
          | { merge_number: number; before_revision: string; landed_revision: string; analysis_version: number; bytes: number }
          | undefined;
        if (!victim) break;
        drop.run(key.repository, victim.merge_number, victim.before_revision, victim.landed_revision, victim.analysis_version);
        used -= victim.bytes;
      }
    },
    bytes: () => Number(all.get()?.bytes),
    removeRepository(repository) {
      remove.run(repository);
    },
  };
}

/** A cache that lives in this process only, for an app started without a database. */
export function createMemoryViewCache(): ViewCache {
  const rows = new Map<string, string>();
  const id = (key: ViewKey) => [key.repository, key.merge, key.before, key.landed, analysisVersion].join('\0');
  return {
    get: (key) => rows.get(id(key)),
    peek: (key)=>rows.get(id(key)),
    put: (key, body) => void rows.set(id(key), body),
    bytes: () => 0,
    removeRepository: () => rows.clear(),
  };
}
