import type { DatabaseSync } from 'node:sqlite';
import { orphanDerivedTables } from './orphan-derived-keys.ts';

export interface AccessIdentity {
  readonly owner: string;
  readonly name: string;
  readonly repositoryId: number;
  readonly upstreamId: number;
  readonly artifactKey: string;
  readonly blocked: boolean;
}
export interface AccessMemberIdentity extends AccessIdentity { readonly membershipEpoch: number }
export type VisibilityReservation = { reserved: true } | { reserved: false; retryAt: number };
export interface SavedRepositoryAddress {
  owner: string;
  name: string;
  branch?: string;
  state: 'bound' | 'reopen-required';
}

/** Seek over the repository-leading indexes rather than enumerate every graph or embedding row. */
const distinctKeys = (table: (typeof orphanDerivedTables)[number]) => `WITH RECURSIVE names(key) AS (
  SELECT MIN(repository) FROM ${table}
  UNION ALL SELECT (SELECT MIN(repository) FROM ${table} WHERE repository > names.key) FROM names WHERE key IS NOT NULL
) SELECT key FROM names WHERE key IS NOT NULL`;

/** All legacy bytes and historical memberships remain in SQLite. The original address is
 * recorded separately before a retired row moves into a name that GitHub URLs cannot use.
 * Existing qualified bindings retain their exact canonical namespace, never a case alias. */
export const repositoryLifecycleMigration = `
  CREATE TABLE repository_visibility_budget (
    id INTEGER PRIMARY KEY CHECK(id=1),
    greatest_clock INTEGER NOT NULL DEFAULT 0,
    paused_until INTEGER NOT NULL DEFAULT 0
  );
  INSERT INTO repository_visibility_budget(id) VALUES(1);
  CREATE TABLE repository_visibility_checks (
    id INTEGER PRIMARY KEY,
    checked_at INTEGER NOT NULL
  );
  CREATE INDEX repository_visibility_checks_time ON repository_visibility_checks(checked_at);
  CREATE TABLE retired_repository_addresses (
    repository_id INTEGER PRIMARY KEY REFERENCES repositories(id) ON DELETE RESTRICT,
    owner TEXT NOT NULL,
    name TEXT NOT NULL,
    branch TEXT,
    retired_at INTEGER NOT NULL
  );
  CREATE INDEX retired_repository_addresses_slug ON retired_repository_addresses(owner COLLATE NOCASE,name COLLATE NOCASE);
  CREATE TABLE visitor_saved_repository_addresses (
    epoch INTEGER PRIMARY KEY AUTOINCREMENT,
    visitor_id TEXT NOT NULL REFERENCES visitors(id) ON DELETE CASCADE,
    owner TEXT COLLATE NOCASE NOT NULL,
    name TEXT COLLATE NOCASE NOT NULL,
    branch TEXT,
    repository_id INTEGER NOT NULL,
    artifact_key TEXT,
    added_at INTEGER NOT NULL,
    UNIQUE(visitor_id,owner,name)
  );
  CREATE INDEX visitor_saved_addresses_repository ON visitor_saved_repository_addresses(repository_id);
  INSERT OR IGNORE INTO visitor_saved_repository_addresses(visitor_id,owner,name,branch,repository_id,artifact_key,added_at)
    SELECT c.visitor_id,r.owner,r.name,COALESCE(r.branch,r.default_branch),r.id,r.artifact_key,c.added_at
    FROM collection_entries c JOIN repositories r ON r.id=c.repository_id
    ORDER BY (r.artifact_key IS NOT NULL AND r.identity_blocked=0) DESC,c.added_at DESC,r.id DESC;
  CREATE TABLE retained_repository_aliases (
    storage_key TEXT PRIMARY KEY,
    original_key TEXT NOT NULL
  ) WITHOUT ROWID;
  CREATE TABLE retained_repository_keys (
    original_key TEXT PRIMARY KEY COLLATE BINARY,
    storage_key TEXT UNIQUE,
    CHECK (storage_key IS NULL OR storage_key LIKE 'retained:%' OR storage_key LIKE 'artifact:%')
  ) WITHOUT ROWID;
  ${orphanDerivedTables.map(table => `INSERT OR IGNORE INTO retained_repository_keys(original_key) ${distinctKeys(table)};`).join('\n  ')}
  -- Refuse an unknown reserved namespace rather than overwrite even one old row.
  CREATE TABLE repository_lifecycle_migration_guard (safe INTEGER CHECK(safe=1));
  INSERT INTO repository_lifecycle_migration_guard SELECT CASE WHEN
    EXISTS(SELECT 1 FROM repositories WHERE owner='@retired' COLLATE NOCASE)
    OR EXISTS(SELECT 1 FROM retained_repository_keys WHERE original_key LIKE 'retained:%' OR original_key LIKE 'artifact:%')
    OR EXISTS(SELECT 1 FROM overview_summaries WHERE cache_key LIKE 'retained:%')
    THEN 0 ELSE 1 END;
  UPDATE retained_repository_keys SET storage_key=COALESCE(
    (SELECT 'artifact:' || r.artifact_key FROM repositories r
      WHERE original_key=r.owner || '/' || r.name COLLATE BINARY AND r.upstream_id IS NOT NULL
        AND r.artifact_key IS NOT NULL AND r.identity_blocked=0),
    'retained:' || lower(hex(original_key)));
  ${orphanDerivedTables.map(table => `UPDATE ${table} SET repository=(SELECT storage_key FROM retained_repository_keys
      WHERE original_key=${table}.repository);`).join('\n  ')}
  -- Existing summary digests were computed with the old address. Preserve them
  -- without letting a new generation's hash accidentally overwrite those receipts.
  UPDATE overview_summaries SET cache_key='retained:' || lower(hex(cache_key));
  INSERT INTO retired_repository_addresses(repository_id,owner,name,branch,retired_at)
    SELECT id,owner,name,COALESCE(branch,default_branch),CAST(strftime('%s','now') AS INTEGER)*1000
    FROM repositories WHERE artifact_key IS NULL OR identity_blocked=1;
  UPDATE repositories SET identity_blocked=1,owner='@retired',name=CAST(id AS TEXT)
    WHERE id IN (SELECT repository_id FROM retired_repository_addresses);
  DROP TABLE repository_lifecycle_migration_guard;
`;

export function createRepositoryLifecycle(db: DatabaseSync) {
  const identity = db.prepare(`SELECT id repositoryId, owner, name, upstream_id upstreamId,
    artifact_key artifactKey, identity_blocked blocked FROM repositories
    WHERE owner=? COLLATE NOCASE AND name=? COLLATE NOCASE AND artifact_key IS NOT NULL
      AND upstream_id IS NOT NULL AND identity_blocked=0 AND NOT EXISTS(
        SELECT 1 FROM retired_repository_addresses a WHERE a.repository_id=repositories.id
      ) LIMIT 2`);
  const member = db.prepare(`SELECT r.id repositoryId,r.owner,r.name,r.upstream_id upstreamId,
    r.artifact_key artifactKey,r.identity_blocked blocked,s.epoch membershipEpoch
    FROM repositories r JOIN visitor_saved_repository_addresses s ON s.repository_id=r.id
      AND s.owner=r.owner COLLATE NOCASE AND s.name=r.name COLLATE NOCASE AND s.artifact_key=r.artifact_key
    JOIN collection_entries c ON c.repository_id=r.id AND c.visitor_id=s.visitor_id
    WHERE s.visitor_id=? AND s.owner=? COLLATE NOCASE AND s.name=? COLLATE NOCASE
      AND r.artifact_key IS NOT NULL AND r.upstream_id IS NOT NULL AND r.identity_blocked=0
      AND NOT EXISTS(SELECT 1 FROM retired_repository_addresses a WHERE a.repository_id=r.id)`);
  const saved = db.prepare(`SELECT s.owner,s.name,s.branch,CASE WHEN r.id IS NOT NULL
        AND e.repository_id IS NOT NULL AND a.repository_id IS NULL THEN 'bound' ELSE 'reopen-required' END state
    FROM visitor_saved_repository_addresses s
    LEFT JOIN repositories r ON r.id=s.repository_id AND r.owner=s.owner COLLATE NOCASE
      AND r.name=s.name COLLATE NOCASE AND r.artifact_key=s.artifact_key AND r.artifact_key IS NOT NULL AND r.upstream_id IS NOT NULL AND r.identity_blocked=0
    LEFT JOIN collection_entries e ON e.repository_id=r.id AND e.visitor_id=s.visitor_id
    LEFT JOIN retired_repository_addresses a ON a.repository_id=r.id
    WHERE s.visitor_id=? ORDER BY s.added_at DESC,s.epoch DESC`);
  const lookup = db.prepare(`SELECT id,owner,name,COALESCE(branch,default_branch) branch,artifact_key,upstream_id,identity_blocked
    FROM repositories WHERE owner=? AND name=? AND identity_blocked=0`);
  const intent = db.prepare(`SELECT epoch,repository_id,artifact_key FROM visitor_saved_repository_addresses
    WHERE visitor_id=? AND owner=? COLLATE NOCASE AND name=? COLLATE NOCASE`);
  const removeIntent = db.prepare(`DELETE FROM visitor_saved_repository_addresses
    WHERE visitor_id=? AND owner=? COLLATE NOCASE AND name=? COLLATE NOCASE`);
  const insertIntent = db.prepare(`INSERT INTO visitor_saved_repository_addresses(visitor_id,owner,name,branch,repository_id,artifact_key,added_at)
    VALUES(?,?,?,?,?,?,?)`);
  const retiredAddress = db.prepare('SELECT 1 FROM retired_repository_addresses WHERE owner=? COLLATE NOCASE AND name=? COLLATE NOCASE LIMIT 1');
  const retired = db.prepare(`SELECT 1 FROM retired_repository_addresses WHERE repository_id=?`);
  const retire = db.prepare(`INSERT INTO retired_repository_addresses(repository_id,owner,name,branch,retired_at)
    SELECT id,owner,name,COALESCE(branch,default_branch),? FROM repositories
    WHERE id=? AND artifact_key=? AND NOT EXISTS(SELECT 1 FROM retired_repository_addresses WHERE repository_id=repositories.id)`);
  const block = db.prepare(`UPDATE repositories SET identity_blocked=1,owner='@retired',name=CAST(id AS TEXT)
    WHERE id=? AND artifact_key=? AND EXISTS(SELECT 1 FROM retired_repository_addresses WHERE repository_id=repositories.id)`);
  const detach = db.prepare(`DELETE FROM collection_entries WHERE visitor_id=? AND repository_id IN(
    SELECT repository_id FROM retired_repository_addresses WHERE owner=? COLLATE NOCASE AND name=? COLLATE NOCASE
    UNION SELECT id FROM repositories WHERE owner=? COLLATE NOCASE AND name=? COLLATE NOCASE
  )`);
  const toIdentity = (row: Record<string, unknown>): AccessIdentity => ({
    owner: String(row.owner), name: String(row.name), repositoryId: Number(row.repositoryId),
    upstreamId: Number(row.upstreamId), artifactKey: String(row.artifactKey), blocked: row.blocked === 1,
  });
  const budget = db.prepare("SELECT greatest_clock,paused_until FROM repository_visibility_budget WHERE id=1");
  const advanceClock = db.prepare("UPDATE repository_visibility_budget SET greatest_clock=? WHERE id=1");
  const pause = db.prepare("UPDATE repository_visibility_budget SET paused_until=MAX(paused_until,?) WHERE id=1");
  const expireChecks = db.prepare("DELETE FROM repository_visibility_checks WHERE checked_at<=?");
  const checkCount = db.prepare("SELECT count(*) total,min(checked_at) oldest FROM repository_visibility_checks");
  const addCheck = db.prepare("INSERT INTO repository_visibility_checks(checked_at) VALUES(?)");
  return {
    // Caller holds BEGIN IMMEDIATE across inspect/prune/reserve. No refund on uncertain outcomes.
    reserveVisibilityCheck(nowMs: number, maxChecksPerHour: number): VisibilityReservation {
      if (!Number.isSafeInteger(nowMs) || nowMs<0 || nowMs>Number.MAX_SAFE_INTEGER-3_600_000 || !Number.isSafeInteger(maxChecksPerHour) || maxChecksPerHour<1 || maxChecksPerHour>48) throw new Error("Invalid visibility budget");
      const b=budget.get()!;
      if (nowMs<Number(b.greatest_clock)) return {reserved:false,retryAt:Math.max(Number(b.greatest_clock),Number(b.paused_until))};
      advanceClock.run(nowMs);
      expireChecks.run(nowMs-3_600_000);
      if (Number(b.paused_until)>nowMs) return {reserved:false,retryAt:Number(b.paused_until)};
      const usage=checkCount.get()!;
      if (Number(usage.total)>=maxChecksPerHour) return {reserved:false,retryAt:Number(usage.oldest)+3_600_000};
      addCheck.run(nowMs);
      return {reserved:true};
    },
    pauseVisibilityChecks(untilMs: number): void {
      if (!Number.isSafeInteger(untilMs) || untilMs<0) throw new Error("Invalid visibility pause");
      pause.run(untilMs);
    },
    wasRetired(owner:string,name:string):boolean { return !!retiredAddress.get(owner,name); },
    accessIdentity(owner: string, name: string): AccessIdentity | undefined {
      const rows = identity.all(owner,name);
      return rows.length === 1 ? toIdentity(rows[0]) : undefined;
    },
    memberIdentity(visitorId: string, owner: string, name: string): AccessMemberIdentity | undefined {
      const row = member.get(visitorId,owner,name);
      return row && { ...toIdentity(row), membershipEpoch: Number(row.membershipEpoch) };
    },
    savedAddresses(visitorId: string): SavedRepositoryAddress[] {
      return saved.all(visitorId).map(row => ({
        owner:String(row.owner),name:String(row.name),
        ...(row.branch ? {branch:String(row.branch)} : {}),
        state:row.state === 'bound' ? 'bound' : 'reopen-required',
      }));
    },
    // Must run inside the existing Store transaction. Explicit add changes the
    // epoch only for a different generation; idempotent repeat opens keep it.
    save(visitorId: string, owner: string, name: string, now: number): boolean {
      const row=lookup.get(owner,name);
      if (!row) return false;
      const old=intent.get(visitorId,owner,name);
      if (old?.repository_id !== row.id || old?.artifact_key !== row.artifact_key) {
        if (old) removeIntent.run(visitorId,owner,name);
        insertIntent.run(visitorId,owner,name,row.branch ?? null,row.id,row.artifact_key ?? null,now);
      }
      return true;
    },
    // Membership removal affects only this visitor, including its retained
    // historical membership; no content, key, or repository row is deleted.
    remove(visitorId: string, owner: string, name: string): boolean {
      const deleted=removeIntent.run(visitorId,owner,name).changes > 0;
      const memberships=detach.run(visitorId,owner,name,owner,name).changes > 0;
      return deleted || memberships;
    },
    retire(repositoryId: number, artifactKey: string, now: number): boolean {
      if (retired.get(repositoryId)) return false;
      if (retire.run(now,repositoryId,artifactKey).changes !== 1) return false;
      if (block.run(repositoryId,artifactKey).changes !== 1) throw new Error('Repository retirement was not atomic');
      return true;
    },
  };
}
