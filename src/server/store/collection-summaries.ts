import type { DatabaseSync } from 'node:sqlite';
import type { RepositorySummaryRecord, RepositorySummaryScope } from '../repositories/index.ts';

/** Every lookup starts with a captured member epoch, then checks its exact
 * visitor, repository generation and address. The only history reads are
 * indexed aggregate counts for admitted browsable repositories. In particular
 * a collection refresh must not read or decode any merge/index/checkpoint rows
 * to describe another visitor's repository. */
const scopedCollectionSql = (includeProgress:boolean) => `
  SELECT r.owner,r.name,r.default_branch,r.status,r.branch,r.failure_reason,r.head_revision,r.artifact_key,
    c.exhausted,
    ${includeProgress ? `CASE WHEN r.status='browsable' THEN
      (SELECT count(*) FROM merges m WHERE m.repository_id=r.id)
    END AS merge_total,
    CASE WHEN r.status='browsable' THEN
      (SELECT count(*) FROM merges m WHERE m.repository_id=r.id AND m.status IN ('ready','partial','failed'))
    END AS merge_done` : 'NULL AS merge_total,NULL AS merge_done'}
  FROM json_each(?) AS captured
  CROSS JOIN visitor_saved_repository_addresses s
  CROSS JOIN repositories r
  CROSS JOIN collection_entries e
  LEFT JOIN import_cursors c ON c.repository_id=r.id AND c.branch=COALESCE(r.branch,r.default_branch)
  WHERE s.epoch=json_extract(captured.value,'$[0]') AND s.visitor_id=?
    AND r.id=s.repository_id AND r.id=json_extract(captured.value,'$[1]')
    AND r.upstream_id=json_extract(captured.value,'$[2]')
    AND s.artifact_key=r.artifact_key AND r.artifact_key=json_extract(captured.value,'$[3]')
    AND r.owner=json_extract(captured.value,'$[4]') COLLATE BINARY
    AND r.name=json_extract(captured.value,'$[5]') COLLATE BINARY
    AND s.owner=r.owner COLLATE NOCASE AND s.name=r.name COLLATE NOCASE
    AND e.visitor_id=s.visitor_id AND e.repository_id=r.id
    AND r.identity_blocked=0 AND NOT EXISTS(SELECT 1 FROM retired_repository_addresses a WHERE a.repository_id=r.id)
  ORDER BY r.owner,r.name`;

export const scopedCollectionSummarySql=scopedCollectionSql(true);
export const scopedCollectionHeaderSql=scopedCollectionSql(false);

const positiveId = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
function memberTuple(member: RepositorySummaryScope['members'][number]) {
  if (!positiveId(member.membershipEpoch) || !positiveId(member.repositoryId) || !positiveId(member.upstreamId) ||
      typeof member.artifactKey !== 'string' || !member.artifactKey ||
      typeof member.owner !== 'string' || typeof member.name !== 'string') return undefined;
  return [member.membershipEpoch,member.repositoryId,member.upstreamId,member.artifactKey,member.owner,member.name];
}

export function describeRepositorySummaryRow(row: Record<string,unknown>): RepositorySummaryRecord {
  // Same schema-25 branch cursor semantics as the released catalogue.
  // Progress is needed only for a browsable row in the existing API.
  const olderAvailable = row.exhausted === 0;
  const record: RepositorySummaryRecord = {
    owner: String(row.owner), name: String(row.name), defaultBranch: String(row.default_branch), status: String(row.status),
    ...(row.branch ? { branch: String(row.branch) } : {}),
    ...(row.failure_reason ? { failureReason: String(row.failure_reason) } : {}),
    ...(row.head_revision ? { headRevision: String(row.head_revision) } : {}),
    ...(Number(row.merge_total) > 0 ? { mergeProgress: { done: Number(row.merge_done), total: Number(row.merge_total) } } : {}),
    ...(olderAvailable ? { olderAvailable: true } : {}),
  };
  if(row.artifact_key!=null) Object.defineProperty(record,'artifactKey',{value:String(row.artifact_key),enumerable:false});
  return record;
}

export function createCollectionSummaryReader(db: DatabaseSync, includeProgress=true) {
  const select = db.prepare(includeProgress ? scopedCollectionSummarySql : scopedCollectionHeaderSql);
  return (scope: RepositorySummaryScope): RepositorySummaryRecord[] => {
    if (!scope.visitorId || !scope.members.length) return [];
    // Only serialize the exact internal member fields; duplicate tuples should
    // not duplicate summaries. There is no user-supplied SQL and no empty
    // scope fallback to a global catalogue.
    const members = new Set<string>();
    for (const member of scope.members) {
      const tuple = memberTuple(member);
      if (tuple) members.add(JSON.stringify(tuple));
    }
    if (!members.size) return [];
    const rows = select.all('['+[...members].join(',')+']',scope.visitorId);
    return rows.map(row => describeRepositorySummaryRow(row));
  };
}
