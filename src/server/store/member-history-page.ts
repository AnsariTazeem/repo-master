import type { DatabaseSync } from 'node:sqlite';
import { AppError } from '../errors.ts';
import type { MergeIndex, RepositoryHistoryPage, RepositoryMemberScope } from '../repositories/index.ts';
import { pageMerges, type PageQuery } from '../merges/page.ts';
import { createCollectionSummaryReader } from './collection-summaries.ts';
import { describeMerge } from './selected-merge.ts';

/** Preserve released ordering and every stored merge, including explicitly
 * imported PRs outside the listed history. No foreign catalogue. */
export const memberHistoryRowsSql = `
  SELECT CASE WHEN typeof(number)='integer' AND number BETWEEN 1 AND 9007199254740991
    THEN number ELSE NULL END AS number,
    url,before,landed,basis,merged_at,title,author,status,reason,label
  FROM merges WHERE repository_id=? ORDER BY merges.number
`;

// Legacy SQLite columns have INTEGER affinity, not a type/range constraint.
// Reject malformed index associations rather than losing a newer receipt:
// the old Number() map could coerce a text/blob association to a valid PR.
// This checks only the selected member's index-number keys, not job payloads.
export const invalidMemberHistoryJobSql = `
  SELECT 1 FROM import_jobs WHERE repository_id=? AND kind='index'
    AND (typeof(merge_number)<>'integer' OR merge_number<1 OR merge_number>9007199254740991)
  LIMIT 1
`;

/** Seek only the latest receipt of each returned PR using the existing
 * index. Never filter by status/version/epoch before choosing latest. */
export const memberHistoryJobsSql = `
  SELECT j.id AS index_job_id,j.merge_number,j.status,j.outcome,j.failure_reason,
    j.progress_done,j.progress_total,j.index_version,j.artifact_data_epoch
  FROM json_each(?) wanted
  CROSS JOIN import_jobs j
  WHERE j.id=(
    SELECT latest.id FROM import_jobs latest
    WHERE latest.repository_id=? AND latest.kind='index' AND latest.merge_number=wanted.value
      AND typeof(latest.merge_number)='integer'
    ORDER BY latest.id DESC LIMIT 1
  )
  ORDER BY wanted.key
`;

type Row = Record<string,unknown>;
type IndexOf = (row:Row)=>MergeIndex;

/** One read transaction binds the captured member, stored PR page and page
 * receipts. This is metadata-only storage, not a branch generation or grant. */
export function createMemberHistoryPageReader(db:DatabaseSync,indexOf:IndexOf) {
  const memberHeader=createCollectionSummaryReader(db,false);
  const history=db.prepare(memberHistoryRowsSql);
  const invalidJob=db.prepare(invalidMemberHistoryJobSql);
  const jobs=db.prepare(memberHistoryJobsSql);
  function snapshot<T>(work:()=>T):T {
    if(db.isTransaction)return work();
    db.exec('BEGIN DEFERRED');
    try {
      const result=work();
      db.exec('COMMIT');
      return result;
    } catch(error) {
      if(db.isTransaction)db.exec('ROLLBACK');
      throw error;
    }
  }
  return (scope:RepositoryMemberScope,query:PageQuery):RepositoryHistoryPage|undefined => snapshot(()=>{
    const repository=memberHeader({visitorId:scope.visitorId,members:[scope.member]})[0];
    if(!repository)return undefined;
    // Validate request syntax after the exact member check, before reading
    // history rows. Preserve the existing PageError and cursor semantics.
    pageMerges([],query);
    const unavailable=()=>new AppError('unavailable','The stored pull request history could not be read. Try again.');
    let rows:Row[];
    try {
      rows=history.all(scope.member.repositoryId);
      if(invalidJob.get(scope.member.repositoryId))throw unavailable();
    } catch {
      throw unavailable();
    }
    // CASE above prevents an out-of-range SQLite integer from reaching the
    // JS number decoder. No malformed candidate is filtered or paginated.
    if(rows.some(row=>typeof row.number!=='number'||!Number.isSafeInteger(row.number)||row.number<1))
      throw unavailable();
    // Keep the exact JS comparator, Unicode search and cursor semantics.
    const page=pageMerges(rows.map(row=>describeMerge(row)),query);
    if(!page.merges.length)return {repository,page};
    const numbers=page.merges.map(merge=>merge.number);
    const index=new Map<number,MergeIndex>();
    try {
      for(const row of jobs.all(JSON.stringify(numbers),scope.member.repositoryId)) {
        if(typeof row.merge_number!=='number'||!Number.isSafeInteger(row.merge_number)||row.merge_number<1)
          throw unavailable();
        index.set(row.merge_number,indexOf(row));
      }
    } catch {
      throw unavailable();
    }
    return {
      repository,
      page: {
        nextCursor:page.nextCursor,
        merges:page.merges.map(merge=>{
          const receipt=index.get(merge.number);
          return receipt ? {...merge,index:receipt} : merge;
        }),
      },
    };
  });
}
