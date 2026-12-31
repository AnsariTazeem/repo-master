import { deepStrictEqual, equal, ok, throws } from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test, type TestContext } from 'node:test';
import { indexerVersion } from '../src/server/indexing/index.ts';
import { AppError } from '../src/server/errors.ts';
import type { AccessMemberIdentity } from '../src/server/store/index.ts';
import { openStore } from '../src/server/store/store.ts';
import { scopedCollectionHeaderSql } from '../src/server/store/collection-summaries.ts';
import { createSelectedMergeReader, selectedMergeSql } from '../src/server/store/selected-merge.ts';
import { createMemberHistoryPageReader, memberHistoryRowsSql, memberHistoryJobsSql, invalidMemberHistoryJobSql } from '../src/server/store/member-history-page.ts';
import { pageMerges, type PageQuery } from '../src/server/merges/page.ts';

const before='a'.repeat(40),landed='b'.repeat(40);
const scope=(member:AccessMemberIdentity,visitorId='a')=>({visitorId,member});
function fixture(t: TestContext) {
  const dir=mkdtempSync(join(tmpdir(),'repo-master-selected-'));
  const path=join(dir,'state.sqlite'),store=openStore(path,[],{verifiedRuntime:true}),raw=new DatabaseSync(path);
  raw.exec('PRAGMA foreign_keys=ON');
  t.after(()=>{raw.close();store.close();rmSync(dir,{recursive:true,force:true});});
  let upstreamId=1;
  const repo=(name:string,visitor='a',status='ready')=>{
    store.enqueueImport({owner:'fixture',name,defaultBranch:'main',branch:'develop',upstreamId:upstreamId++},1);
    const member=store.addBoundReceipt(visitor,store.accessIdentity('fixture',name)!)!;
    ok(member);
    raw.prepare('UPDATE repositories SET status=?,head_revision=? WHERE id=?').run(status,landed,member.repositoryId);
    return member;
  };
  const merge=(member:AccessMemberIdentity,number:number,status='ready')=>{
    raw.prepare(`INSERT INTO merges(repository_id,number,url,before,landed,basis,merged_at,title,author,status,reason,label)
      VALUES(?,?,?, ?,?,'merge-commit','2026-01-01T00:00:00Z',?,'fixture-author',?,'fixture reason','fixture label')`)
      .run(member.repositoryId,number,'https://example.test/pr/'+number,before,landed,'PR '+number,status);
  };
  const index=(member:AccessMemberIdentity,number:number,status:string,epoch=1,version=indexerVersion)=>{
    const row=raw.prepare(`INSERT INTO import_jobs(repository_id,branch,merge_limit,status,max_attempts,run_after,
      kind,merge_number,outcome,progress_done,progress_total,index_version,artifact_data_epoch,failure_reason)
      VALUES(?,'',0,?,3,0,'index',?,'partial',3,4,?,?,'fixture failure')`).run(member.repositoryId,status,number,version,epoch);
    return Number(row.lastInsertRowid);
  };
  return {store,raw,path,repo,merge,index};
}

test('exact merge metadata retains released status and only latest per-merge receipt',t=>{
  const f=fixture(t),a=f.repo('Alpha','a','browsable'),b=f.repo('Other','b');
  f.merge(a,8);f.merge(a,3,'partial');f.merge(a,11,'importing');f.merge(a,12,'failed');f.merge(b,3);
  f.index(a,3,'failed');f.index(a,3,'queued');
  f.index(a,8,'done',1,'old-indexer');
  f.index(a,11,'running');f.index(a,12,'failed');
  f.index(b,3,'running');
  const full=f.store.repositories().find(x=>x.name==='Alpha')!;
  f.store.repositories=()=>{throw new Error('global catalogue must not run');};
  for(const merge of full.merges){
    const selected=f.store.memberMerge(scope(a),merge.number)!;
    ok(selected);deepStrictEqual(selected.merge,merge);
    equal(selected.repository.artifactKey,full.artifactKey);
    ok(!('merges' in selected.repository));ok(!('mergeProgress' in selected.repository));
  }
  deepStrictEqual(f.store.memberMerge(scope(a),3)!.merge.index,{status:'inventory-ready'});
  deepStrictEqual(f.store.memberMerge(scope(a),8)!.merge.index,{status:'inventory-ready'});
  deepStrictEqual(f.store.memberMerge(scope(a),11)!.merge.index,{status:'indexing',progress:{done:3,total:4}});
  deepStrictEqual(f.store.memberMerge(scope(a),12)!.merge.index,{status:'failed',reason:'fixture failure'});
});

test('exact member merge only reads selected latest receipt, retains PR metadata and nonenumerable artifact',t=>{
  const f=fixture(t),a=f.repo('Alpha','a','browsable'),b=f.repo('Other','b');
  for(const n of [2,3,4])f.merge(a,n);
  f.merge(b,3);
  f.index(a,3,'failed');
  f.index(a,2,'done');f.index(a,4,'running');f.index(b,3,'running');
  const latest=f.index(a,3,'running');
  const full=f.store.repositories().find(x=>x.name===a.name)!;
  const actual=f.store.memberMerge(scope(a),3)!;
  deepStrictEqual(actual.merge,full.merges.find(x=>x.number===3));
  equal(actual.repository.name,full.name);equal(actual.repository.artifactKey,a.artifactKey);
  ok(!('merges' in actual.repository));ok(!('mergeProgress' in actual.repository));
  ok(!JSON.stringify(actual).includes(a.artifactKey));
  let seen:number[]=[];
  const reader=createSelectedMergeReader(f.raw,row=>{
    seen.push(Number(row.index_job_id));return {status:'inventory-ready'};
  });
  const prior=f.raw.prepare('PRAGMA data_version').get()!.data_version;
  const exact=reader(scope(a),3);
  ok(exact);deepStrictEqual(seen,[latest]);
  seen=[];equal(reader(scope(a),100),undefined);deepStrictEqual(seen,[]);
  equal(reader(scope(b),3),undefined);deepStrictEqual(seen,[]);
  equal(reader(scope(a),1.1),undefined);equal(reader(scope(a),Number.MAX_SAFE_INTEGER+1),undefined);
  equal(f.raw.prepare('PRAGMA data_version').get()!.data_version,prior);
  // Also valid inside caller-owned transaction; it is never consumed by this read.
  f.raw.exec('BEGIN DEFERRED');
  try{ok(reader(scope(a),3));ok(f.raw.isTransaction);}finally{f.raw.exec('ROLLBACK');}
});

test('header and exact merge are from one read snapshot across a concurrent pinned-row update',t=>{
  const f=fixture(t),member=f.repo('Alpha');
  f.merge(member,7);f.index(member,7,'done');
  const writer=new DatabaseSync(f.path);t.after(()=>writer.close());
  const prepare=f.raw.prepare.bind(f.raw);
  let armed=true;
  t.mock.method(f.raw,'prepare',(sql:string)=>{
    const stmt=prepare(sql);
    if(sql===scopedCollectionHeaderSql){
      const all=stmt.all.bind(stmt);
      Object.defineProperty(stmt,'all',{value:(...args:Parameters<typeof all>)=>{
        const rows=all(...args);
        if(armed){
          armed=false;
          // The reader has its exact original membership header but has
          // not requested the merge row yet. An independent WAL writer can
          // publish a new landed pin here, not splice it into the snapshot.
          writer.prepare("UPDATE merges SET landed=?,title=? WHERE repository_id=? AND number=7")
            .run('c'.repeat(40),'replacement pin',member.repositoryId);
        }
        return rows;
      }});
    }
    return stmt;
  });
  const read=createSelectedMergeReader(f.raw,()=>({status:'indexed'}));
  const old=read(scope(member),7)!;
  equal(old.merge.landed,landed);equal(old.merge.title,'PR 7');
  const current=read(scope(member),7)!;
  equal(current.merge.landed,'c'.repeat(40));equal(current.merge.title,'replacement pin');
  equal(current.repository.artifactKey,member.artifactKey);
});

test('selected reads reject stale/foreign captured member before reading even one receipt',t=>{
  const f=fixture(t),first=f.repo('Alpha'),other=f.repo('Other','b');
  f.merge(first,7);f.index(first,7,'running');f.merge(other,7);f.index(other,7,'done');
  const check=(member:AccessMemberIdentity,visitorId='a')=>{
    equal(f.store.memberMerge(scope(member,visitorId),7),undefined);
  };
  check(other);check({...first,upstreamId:other.upstreamId});check({...first,artifactKey:other.artifactKey});
  check({...first,repositoryId:other.repositoryId});check({...first,name:'alpha'});
  ok(f.store.remove('a',first.owner,first.name));check(first);
  const again=f.store.addBoundReceipt('a',first)!;check(first);
  ok(f.store.memberMerge(scope(again),7));
  ok(f.store.retireIdentity(first.repositoryId,first.artifactKey));check(first);check(again);
  const replacement=f.repo('Alpha');f.merge(replacement,7);check(again);
  ok(f.store.memberMerge(scope(replacement),7));
});

test('narrow SQL seeks exact repository/merge/latest job indexes without aggregate history on exact header',t=>{
  const f=fixture(t),member=f.repo('A');
  const plan=(sql:string,...params:(number|string)[])=>f.raw.prepare('EXPLAIN QUERY PLAN '+sql).all(...params)
    .map(x=>String(x.detail));
  const exact=plan(selectedMergeSql,member.repositoryId,7);
  t.diagnostic('exact: '+exact.join(' | '));
  ok(exact.some(x=>/SEARCH m USING .*\(repository_id=\? AND number=\?\)/.test(x)));
  ok(exact.some(x=>/SEARCH latest USING .*\(repository_id=\? AND kind=\? AND merge_number=\?\)/.test(x)));
  ok(exact.every(x=>!/^SCAN (r|m|j|latest)\b/.test(x)));
  ok(!/\bmerges\b/.test(scopedCollectionHeaderSql));
  const tuple=[member.membershipEpoch,member.repositoryId,member.upstreamId,member.artifactKey,member.owner,member.name];
  const headerPlan=plan(scopedCollectionHeaderSql,JSON.stringify([tuple]),'a');
  ok(headerPlan.every(x=>!/^SCAN (s|r|e|c|a)\b/.test(x)));
  ok(!headerPlan.some(x=>/SEARCH m USING/.test(x)));
});

test('captured artifact recency cannot mutate a replacement at the same address',t=>{
  const f=fixture(t),first=f.repo('Alpha');
  const recency=(member:AccessMemberIdentity)=>f.raw.prepare('SELECT last_used_at FROM repositories WHERE id=?').get(member.repositoryId)?.last_used_at;
  f.store.touchRepository(first.owner,first.name,10,first.artifactKey);
  equal(recency(first),10);
  ok(f.store.retireIdentity(first.repositoryId,first.artifactKey));
  const second=f.repo(first.name),initial=recency(second);
  f.store.touchRepository(first.owner,first.name,20,first.artifactKey);
  equal(recency(second),initial);equal(recency(first),10);
  f.store.touchRepository(second.owner,second.name,30,second.artifactKey);
  equal(recency(second),30);
  f.store.touchRepository(second.owner,second.name,40); // existing legacy/internal call behavior
  equal(recency(second),40);
});

test('member history page matches existing JS ordering, Unicode and pinned search plus latest receipts',t=>{
  const f=fixture(t),a=f.repo('Alpha'),b=f.repo('Other','b');
  for(const n of [12,120,21,3,5,6])f.merge(a,n,n===3?'failed':n===21?'queued':'ready');
  f.merge(b,999);
  const change=f.raw.prepare('UPDATE merges SET merged_at=?,title=?,author=?,history_listed=? WHERE repository_id=? AND number=?');
  change.run('2026-01-01T00:00:00Z','Straße café','İpek',1,a.repositoryId,12);
  change.run('2026-01-01T00:00:00Z','STRASSE CAFE','Åsa',1,a.repositoryId,120);
  change.run(null,null,null,1,a.repositoryId,21);
  change.run('non-ISO','cafe\u0301','Élodie',0,a.repositoryId,3);
  change.run('2026-01-02T00:00:00Z','','',1,a.repositoryId,5);
  f.index(a,12,'failed');f.index(a,12,'running');f.index(a,120,'done',0);
  f.index(a,21,'failed');f.index(a,3,'done',1,'old-indexer');f.index(b,999,'done');
  f.raw.prepare('INSERT INTO import_cursors(repository_id,branch) VALUES(?,?)').run(a.repositoryId,'develop');
  const full=f.store.repositories().find(r=>r.name==='Alpha')!;
  f.store.repositories=()=>{throw Error('global catalogue must not run');};
  for(const query of [
    {},{limit:'1'},{limit:'300'},{q:' #0012 '},{q:'12'},{q:' CAFÉ '},{q:'cafe\u0301'},
    {q:'İPEK'},{q:'ÅSA'},{q:'AAAAAA'},{q:'AAAAA'},{q:'BBBBBB'},{q:'#'},{q:'no match'},
  ] satisfies PageQuery[]) {
    const result=f.store.memberHistoryPage(scope(a),query)!;
    deepStrictEqual(result.page,pageMerges(full.merges,query));
    equal(result.repository.artifactKey,a.artifactKey);
    equal(result.repository.olderAvailable,true);
    ok(!JSON.stringify(result).includes(a.artifactKey));
  }
  for(const q of ['', '#12','café','i\u0307','aaaaaa']) {
    let cursor:string|undefined;const actual:number[]=[];
    for(let i=0;i<=full.merges.length;i++) {
      const query={limit:'1',q,...(cursor?{cursor}:{})};
      const expected=pageMerges(full.merges,query),page=f.store.memberHistoryPage(scope(a),query)!.page;
      deepStrictEqual(page,expected);actual.push(...page.merges.map(m=>m.number));
      if(!page.nextCursor)break;
      ok(page.nextCursor!==cursor);cursor=page.nextCursor;
    }
    deepStrictEqual(actual,pageMerges(full.merges,{q,limit:'100'}).merges.map(m=>m.number));
  }
});

test('member page decodes only latest page receipts and refuses an expired captured member',t=>{
  const f=fixture(t),a=f.repo('Alpha'),b=f.repo('Other','b');
  for(const n of [1,2,3])f.merge(a,n);
  f.merge(b,3);
  f.index(a,3,'failed');const latest=f.index(a,3,'queued',0);f.index(a,2,'done');f.index(b,3,'done');
  const seen:number[]=[];
  const reader=createMemberHistoryPageReader(f.raw,row=>{seen.push(Number(row.index_job_id));return {status:'inventory-ready'};});
  const page=reader(scope(a),{limit:'1'})!;
  deepStrictEqual(page.page.merges.map(m=>m.number),[3]);
  deepStrictEqual(seen,[latest]);
  equal(reader(scope(b),{limit:'1'}),undefined);
  equal(reader(scope({...a,membershipEpoch:a.membershipEpoch+1}),{limit:'1'}),undefined);
  equal(reader(scope({...a,artifactKey:b.artifactKey}),{limit:'1'}),undefined);
  ok(f.store.remove('a',a.owner,a.name));
  equal(reader(scope(a),{limit:'1'}),undefined);
  const again=f.store.addBoundReceipt('a',f.store.accessIdentity(a.owner,a.name)!)!;
  equal(reader(scope(a),{limit:'1'}),undefined);
  ok(reader(scope(again),{limit:'1'}));
  deepStrictEqual(seen,[latest,latest]);
  const plan=f.raw.prepare('EXPLAIN QUERY PLAN '+memberHistoryJobsSql).all('[3]',a.repositoryId).map(x=>String(x.detail));
  ok(plan.some(x=>/SEARCH latest USING .*repository_id=\? AND kind=\? AND merge_number=\?/.test(x)),plan.join('|'));
  ok(plan.every(x=>!/^SCAN (j|latest)\b/i.test(x)),plan.join('|'));
});

test('member page metadata and latest receipt share the same read snapshot',t=>{
  const f=fixture(t),a=f.repo('Alpha');
  f.merge(a,7);const old=f.index(a,7,'done');
  const writer=new DatabaseSync(f.path);t.after(()=>writer.close());
  const prepare=f.raw.prepare.bind(f.raw);let changed=false;
  t.mock.method(f.raw,'prepare',(sql:string)=>{
    const stmt=prepare(sql);
    if(sql===memberHistoryRowsSql){
      const all=stmt.all.bind(stmt);
      Object.defineProperty(stmt,'all',{value:(...args:Parameters<typeof all>)=>{
        const result=all(...args);
        if(!changed){
          changed=true;
          writer.prepare("UPDATE merges SET title='after',landed=? WHERE repository_id=? AND number=7").run('c'.repeat(40),a.repositoryId);
          writer.prepare("INSERT INTO import_jobs(repository_id,branch,merge_limit,status,max_attempts,run_after,kind,merge_number,artifact_data_epoch) VALUES(?,'',0,'queued',3,0,'index',7,1)").run(a.repositoryId);
        }
        return result;
      }});
    }
    return stmt;
  });
  const seen:number[]=[];const reader=createMemberHistoryPageReader(f.raw,row=>{seen.push(Number(row.index_job_id));return {status:'inventory-ready'};});
  const first=reader(scope(a),{limit:'1'})!;
  equal(first.page.merges[0].title,'PR 7');equal(first.page.merges[0].landed,landed);
  deepStrictEqual(seen,[old]);
  const current=reader(scope(a),{limit:'1'})!;
  equal(current.page.merges[0].title,'after');equal(current.page.merges[0].landed,'c'.repeat(40));
  ok(seen[1]>old);
  f.raw.exec('BEGIN DEFERRED');
  try{ok(reader(scope(a),{limit:'1'}));ok(f.raw.isTransaction);}finally{f.raw.exec('ROLLBACK');}
});

test('member page rejects any malformed stored PR number without a false terminal page',t=>{
  const f=fixture(t),a=f.repo('Alpha'),b=f.repo('Other','b');
  f.merge(a,1);f.merge(a,7);f.merge(b,7);
  const update=f.raw.prepare('UPDATE merges SET number=? WHERE repository_id=? AND number=7');
  const restore=f.raw.prepare('UPDATE merges SET number=7 WHERE repository_id=? AND number<>1');
  const bad=[0,-1,1.5,'bad','0x7',9_007_199_254_740_992n,Buffer.from([7])] as const;
  const unavailable=(error:unknown)=>error instanceof AppError&&error.status===503
    &&error.message==='The stored pull request history could not be read. Try again.';
  for(const number of bad){
    update.run(number,a.repositoryId);
    try{
      // Invalid rows fail even when a filter would otherwise produce no
      // records or a tiny page would not contain the invalid candidate.
      for(const query of [{limit:'1'},{q:'#1'},{q:'not found'}])
        throws(()=>f.store.memberHistoryPage(scope(a),query),unavailable);
      equal(f.store.memberHistoryPage(scope(b,'b'),{limit:'1'})!.page.merges[0].number,7);
      equal(f.store.memberHistoryPage(scope(a,'b'),{limit:'1'}),undefined);
      ok(!f.raw.isTransaction);
    }finally{restore.run(a.repositoryId);}
  }
  update.run(Number.MAX_SAFE_INTEGER,a.repositoryId);
  const first=f.store.memberHistoryPage(scope(a),{limit:'1'})!.page;
  equal(first.merges[0].number,Number.MAX_SAFE_INTEGER);ok(first.nextCursor);
  const second=f.store.memberHistoryPage(scope(a),{limit:'1',cursor:first.nextCursor!})!.page;
  deepStrictEqual(second.merges.map(m=>m.number),[1]);equal(second.nextCursor,null);
});

test('member page receipt lookup rejects malformed legacy index aliases and keeps exact integer latest ordering',t=>{
  const f=fixture(t),a=f.repo('Alpha'),b=f.repo('Other','b');
  f.merge(a,7);f.merge(a,8);f.merge(b,7);
  f.index(a,7,'done');const latest=f.index(a,7,'running');f.index(a,8,'done');
  const insert=f.raw.prepare(`INSERT INTO import_jobs(repository_id,branch,merge_limit,status,max_attempts,run_after,
    kind,merge_number,artifact_data_epoch) VALUES(?,'',0,'failed',3,0,'index',?,1)`);
  const remove=f.raw.prepare('DELETE FROM import_jobs WHERE id=?');
  const unavailable=(error:unknown)=>error instanceof AppError&&error.status===503
    &&error.message==='The stored pull request history could not be read. Try again.';
  // INTEGER affinity canonicalizes ordinary decimal numeric text, so it
  // remains a genuine integer association with exact legacy parity.
  const decimal=insert.run(a.repositoryId,'0007').lastInsertRowid;
  equal(f.raw.prepare('SELECT typeof(merge_number) AS type FROM import_jobs WHERE id=?').get(decimal)?.type,'integer');
  deepStrictEqual(f.store.memberHistoryPage(scope(a),{q:'#7'})!.page,
    pageMerges(f.store.repositories().find(r=>r.name===a.name)!.merges,{q:'#7'}));
  remove.run(decimal);
  for(const value of [null,0,-1,1.5,'bad','0x7',9_007_199_254_740_992n,Buffer.from([7])]){
    const id=insert.run(a.repositoryId,value).lastInsertRowid;
    try {
      throws(()=>f.store.memberHistoryPage(scope(a),{q:'#7'}),unavailable);
      throws(()=>f.store.memberHistoryPage(scope(a),{q:'not found'}),unavailable);
      ok(f.store.memberHistoryPage(scope(b,'b'),{q:'#7'}));
    }finally{remove.run(id);}
  }
  const seen:number[]=[];
  const reader=createMemberHistoryPageReader(f.raw,row=>{
    seen.push(Number(row.index_job_id));return {status:'inventory-ready'};
  });
  ok(reader(scope(a),{q:'#7'}));deepStrictEqual(seen,[latest]);
  const plan=f.raw.prepare('EXPLAIN QUERY PLAN '+invalidMemberHistoryJobSql).all(a.repositoryId).map(x=>String(x.detail));
  ok(plan.some(x=>/SEARCH import_jobs USING .*repository_id=\? AND kind=\?/.test(x)),plan.join('|'));
  ok(!plan.some(x=>/^SCAN import_jobs\b/i.test(x)),plan.join('|'));
});

test('member page validates paging query after exact member admission and before history reads',t=>{
  const f=fixture(t),a=f.repo('Alpha'),b=f.repo('Other','b');
  f.merge(a,7);
  const prepare=f.raw.prepare.bind(f.raw);let scans=0;
  t.mock.method(f.raw,'prepare',(sql:string)=>{
    const stmt=prepare(sql);
    if(sql===memberHistoryRowsSql||sql===invalidMemberHistoryJobSql||sql===memberHistoryJobsSql){
      for(const method of ['all','get'] as const){
        const call=stmt[method].bind(stmt);
        Object.defineProperty(stmt,method,{value:(...args:Parameters<typeof call>)=>{scans++;return Reflect.apply(call,stmt,args);}});
      }
    }
    return stmt;
  });
  const reader=createMemberHistoryPageReader(f.raw,()=>({status:'inventory-ready'}));
  for(const query of [{limit:'0'},{limit:'1.5'},{limit:['1','2']},{q:['a','b']},{cursor:'!'},
    {cursor:Buffer.from('0|2026-01-01').toString('base64url')}] satisfies PageQuery[]){
    let expected:unknown;
    try{pageMerges([],query);}catch(error){expected=error;}
    ok(expected instanceof AppError);
    throws(()=>reader(scope(a),query),error=>error instanceof AppError&&error.status===400&&error.message===expected.message);
    equal(reader(scope(b),query),undefined);
  }
  equal(scans,0);
  ok(reader(scope(a),{limit:'1'}));ok(scans>0);
});
