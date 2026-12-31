import type { DatabaseSync } from 'node:sqlite';
import { commitPattern } from '../git/index.ts';
import type { RepositoryMemberScope, RepositoryRevisionSelection } from '../repositories/index.ts';
import { createCollectionSummaryReader } from './collection-summaries.ts';

/** Only a usable comparison in the captured repository can admit a revision.
 * Direct-link PRs outside the history window remain in the catalogue. This is
 * a bounded returned-row read, not a claim of constant-time search inside one
 * repository or a stronger branch-authority guarantee. */
export const memberRevisionSql = `
  SELECT 1 AS present FROM merges m
  WHERE m.repository_id=? AND (m.status IN ('ready','partial') OR m.status IS NULL OR m.status='')
    AND (m.before=? COLLATE BINARY OR m.landed=? COLLATE BINARY)
  LIMIT 1
`;

export function createMemberRevisionReader(db:DatabaseSync) {
  const memberHeader=createCollectionSummaryReader(db,false);
  const exact=db.prepare(memberRevisionSql);
  // Match the selected comparison reader: header and existence proof share
  // one SQLite read snapshot; original visitor proof is still checked outside.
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
  return (scope:RepositoryMemberScope,revision?:string):RepositoryRevisionSelection|undefined => {
    return snapshot(()=>{
      const repository=memberHeader({visitorId:scope.visitorId,members:[scope.member]})[0];
      if(!repository)return undefined;
      if(typeof revision!=='string'||!commitPattern.test(revision))return {repository,catalogued:false};
      const catalogued=repository.headRevision===revision||!!exact.get(scope.member.repositoryId,revision,revision);
      return {repository,revision,catalogued};
    });
  };
}
