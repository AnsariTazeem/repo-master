import type { DatabaseSync } from 'node:sqlite';
import type { ImportStatus, MergeBasis, MergeIndex, MergeRecord, RepositoryMemberScope,
  RepositoryMergeSelection } from '../repositories/index.ts';
import { createCollectionSummaryReader } from './collection-summaries.ts';

/** Seek the exact PR and only the latest associated index job, using the
 * existing schema indexes. No other PR or historical receipt is loaded. */
export const selectedMergeSql = `
  SELECT m.number,m.url,m.before,m.landed,m.basis,m.merged_at,m.title,m.author,m.status,m.reason,m.label,
    j.id AS index_job_id,j.status AS index_status,j.outcome,j.failure_reason,j.progress_done,j.progress_total,j.index_version,j.artifact_data_epoch
  FROM merges m
  JOIN repositories r ON r.id=m.repository_id
  LEFT JOIN import_jobs j ON j.id=(
    SELECT latest.id FROM import_jobs latest
    WHERE latest.repository_id=m.repository_id AND latest.kind='index' AND latest.merge_number=m.number
    ORDER BY latest.id DESC LIMIT 1
  )
  WHERE m.repository_id=? AND r.identity_blocked=0 AND m.number=?
`;

type Row = Record<string,unknown>;
type IndexOf = (row:Row)=>MergeIndex;

export function describeMerge(row: Row,index?:MergeIndex): MergeRecord {
  return {
    number:Number(row.number),url:String(row.url),before:String(row.before),landed:String(row.landed),
    ...(row.basis ? {basis:row.basis as MergeBasis} : {}),
    ...(row.merged_at ? {mergedAt:String(row.merged_at)} : {}),
    ...(row.title ? {title:String(row.title)} : {}),
    ...(row.author ? {author:String(row.author)} : {}),
    status:row.status as ImportStatus,
    ...(row.reason ? {reason:String(row.reason)} : {}),
    ...(row.label ? {label:String(row.label)} : {}),
    ...(index ? {index} : {}),
  };
}

export function createSelectedMergeReader(db:DatabaseSync,indexOf:IndexOf) {
  const memberHeader = createCollectionSummaryReader(db,false);
  const exact = db.prepare(selectedMergeSql);
  const decode = (row:Row) => describeMerge(row,row.index_job_id!=null ? indexOf({...row,status:row.index_status}) : undefined);
  // One SQLite read snapshot prevents concurrent rowid/artifact replacement
  // from splicing another repository onto the captured member's header.
  // Existing access onSend proof remains authoritative; this grants no access.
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
  return (scope:RepositoryMemberScope,number:number):RepositoryMergeSelection|undefined => {
    if(!Number.isSafeInteger(number)||number<1)return undefined;
    return snapshot(()=>{
      const repository=memberHeader({visitorId:scope.visitorId,members:[scope.member]})[0];
      if(!repository)return undefined;
      const raw=exact.get(scope.member.repositoryId,number);
      if(!raw)return undefined;
      return {repository,merge:decode(raw)};
    });
  };
}
