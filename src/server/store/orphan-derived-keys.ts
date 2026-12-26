import type { DatabaseSync } from 'node:sqlite';

export const orphanDerivedTables=['graph_snapshots','graph_blob_parses','embedding_units','embedding_progress','overview_summaries','merge_views'] as const;
type DerivedTable=(typeof orphanDerivedTables)[number];

/** SQLite NOCASE cannot use these tables' existing BINARY repository indexes.
 * Seek once per distinct repository key; delete only matching exact keys.
 * An unusually large collection of distinct keys falls back to the original
 * query before any writes, so every alias is still removed. The caller owns
 * the write transaction and has already ruled out a live catalog slot. */
export function deleteFoldedRepository(db:DatabaseSync,table:DerivedTable,repository:string):boolean {
  const fallback=()=>db.prepare(`DELETE FROM ${table} WHERE repository=? COLLATE NOCASE`).run(repository).changes>0;
  const first=db.prepare(`SELECT repository,repository=? COLLATE NOCASE AS matches FROM ${table} ORDER BY repository COLLATE BINARY LIMIT 1`);
  const next=db.prepare(`SELECT repository,repository=? COLLATE NOCASE AS matches FROM ${table}
    WHERE repository>? COLLATE BINARY ORDER BY repository COLLATE BINARY LIMIT 1`);
  const matches:string[]=[];
  let row=first.get(repository),seen=0;
  while(row){
    if(++seen>256)return fallback();
    if(typeof row.repository!=='string')return fallback();
    if(row.matches===1)matches.push(row.repository);
    row=next.get(repository,row.repository);
  }
  const remove=db.prepare(`DELETE FROM ${table} WHERE repository=? COLLATE BINARY`);
  let changed=false;
  for(const exact of matches)if(remove.run(exact).changes>0)changed=true;
  return changed;
}


 /** Register legacy residue as inert metadata without rewriting its physical key or payload. */
export function archiveFoldedRepository(db:DatabaseSync,table:DerivedTable,repository:string):void {
  const first=db.prepare(`SELECT repository,repository=? COLLATE NOCASE AS matches FROM ${table} ORDER BY repository COLLATE BINARY LIMIT 1`);
  const next=db.prepare(`SELECT repository,repository=? COLLATE NOCASE AS matches FROM ${table}
    WHERE repository>? COLLATE BINARY ORDER BY repository COLLATE BINARY LIMIT 1`);
  const register=db.prepare("INSERT OR IGNORE INTO retained_repository_keys(original_key,storage_key) VALUES(?,'retained:'||lower(hex(?)))");
  let row=first.get(repository),seen=0;
  while(row){
    if(++seen>256){
      db.prepare(`INSERT OR IGNORE INTO retained_repository_keys(original_key,storage_key)
        SELECT DISTINCT repository,'retained:'||lower(hex(repository)) FROM ${table} WHERE repository=? COLLATE NOCASE`).run(repository);
      return;
    }
    if(row.matches===1)register.run(row.repository,row.repository);
    row=next.get(repository,row.repository);
  }
}
