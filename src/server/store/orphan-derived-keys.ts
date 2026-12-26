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


/** Move post-migration alias residue to its own immutable retained namespace.
 * Call only after proving no catalog slot; keep historical vectors and body bytes.
 * UUID batch and hex(original) are unambiguous and never valid GitHub addresses. */
export function archiveFoldedRepository(db: DatabaseSync, table: DerivedTable, repository: string, batch: string): void {
  const first = db.prepare(`SELECT repository,repository=? COLLATE NOCASE AS matches FROM ${table} ORDER BY repository COLLATE BINARY LIMIT 1`);
  const next = db.prepare(`SELECT repository,repository=? COLLATE NOCASE AS matches FROM ${table}
    WHERE repository>? COLLATE BINARY ORDER BY repository COLLATE BINARY LIMIT 1`);
  const keys: string[] = [];
  let row=first.get(repository),seen=0;
  while (row) {
    if (++seen>256) {
      keys.splice(0,keys.length,...db.prepare(`SELECT DISTINCT repository FROM ${table} WHERE repository=? COLLATE NOCASE`)
        .all(repository).map(value=>String(value.repository)));
      break;
    }
    if (row.matches===1) keys.push(String(row.repository));
    row=next.get(repository,String(row.repository));
  }
  for (const exact of keys) {
    const target='retained:late:'+batch+':'+Buffer.from(exact).toString('hex');
    db.prepare('INSERT OR IGNORE INTO retained_repository_aliases(storage_key,original_key) VALUES(?,?)').run(target,exact);
    if (table === 'overview_summaries') {
      db.prepare(`UPDATE ${table} SET repository=?,cache_key='retained:late:' || ? || ':' || lower(hex(cache_key))
         WHERE repository=? COLLATE BINARY`).run(target,batch,exact);
    } else {
      db.prepare(`UPDATE ${table} SET repository=? WHERE repository=? COLLATE BINARY`).run(target,exact);
    }
  }
}
