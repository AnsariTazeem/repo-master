import type { DatabaseSync } from 'node:sqlite';
import type { ImportStatus, RepositoryRecord } from '../repositories/index.ts';

/** Internal import-admission metadata, not a content read or access grant. */
export type ImportAdmissionHeader = Pick<RepositoryRecord,
  'owner' | 'name' | 'defaultBranch' | 'branch' | 'status' | 'failureReason' | 'artifactKey' | 'olderAvailable'>;

export interface ImportAdmissionState {
  repository: ImportAdmissionHeader;
  /** Present only for ordinary (not targeted PR) admission. */
  queuedMerge?: boolean;
  /** Present only when the requested PR exists in the current catalogue. */
  selectedMerge?: { status: ImportStatus };
}

export interface ImportAdmissionReader {
  importAdmissionHeader(owner: string, name: string): ImportAdmissionHeader | undefined;
  importAdmissionState(owner: string, name: string, pullNumber?: number): ImportAdmissionState | undefined;
  importRepositoryCount(): number;
}

// Keep the full catalogue's exact case, blocked-row and cursor semantics.
// Admission does not need history DTOs, index jobs, or progress counts. These
// queries are advisory; the actual identity, membership and write fences stay
// in ImportService and the Store's existing writer transactions.
const columns = 'r.owner,r.name,r.default_branch,r.branch,r.status,r.failure_reason,r.artifact_key,c.exhausted';
const address = `FROM repositories r
  LEFT JOIN import_cursors c ON c.repository_id=r.id AND c.branch=COALESCE(r.branch,r.default_branch)
  WHERE r.owner=? COLLATE BINARY AND r.name=? COLLATE BINARY AND r.identity_blocked=0`;

export const importAdmissionHeaderSql = `SELECT ${columns} ${address}`;
export const importAdmissionQueuedSql = `SELECT ${columns},
  EXISTS(SELECT 1 FROM merges m WHERE m.repository_id=r.id AND m.status='queued') AS queued_merge
  ${address}`;
export const importAdmissionTargetSql = `SELECT ${columns},
  (SELECT m.status FROM merges m WHERE m.repository_id=r.id AND m.number=?) AS selected_status
  ${address}`;
export const importRepositoryCountSql = 'SELECT count(*) AS total FROM repositories WHERE identity_blocked=0';

function header(row: Record<string, unknown>): ImportAdmissionHeader {
  const record: ImportAdmissionHeader = {
    owner: String(row.owner), name: String(row.name), defaultBranch: String(row.default_branch),
    status: String(row.status),
    ...(row.branch ? { branch: String(row.branch) } : {}),
    ...(row.failure_reason ? { failureReason: String(row.failure_reason) } : {}),
    ...(row.exhausted === 0 ? { olderAvailable: true } : {}),
  };
  if (row.artifact_key != null) Object.defineProperty(record, 'artifactKey', { value: String(row.artifact_key), enumerable: false });
  return record;
}

export function createImportAdmissionReader(db: DatabaseSync): ImportAdmissionReader {
  const selectHeader = db.prepare(importAdmissionHeaderSql);
  const selectQueued = db.prepare(importAdmissionQueuedSql);
  const selectTarget = db.prepare(importAdmissionTargetSql);
  const count = db.prepare(importRepositoryCountSql);
  return {
    importAdmissionHeader(owner, name) {
      const row = selectHeader.get(owner, name);
      return row && header(row);
    },
    importAdmissionState(owner, name, pullNumber) {
      if (pullNumber === undefined) {
        const row = selectQueued.get(owner, name);
        return row && { repository: header(row), queuedMerge: row.queued_merge === 1 };
      }
      const row = selectTarget.get(pullNumber, owner, name);
      return row && { repository: header(row), ...(row.selected_status != null
        ? { selectedMerge: { status: row.selected_status as ImportStatus } } : {}) };
    },
    importRepositoryCount() {
      return Number(count.get()!.total);
    },
  };
}
