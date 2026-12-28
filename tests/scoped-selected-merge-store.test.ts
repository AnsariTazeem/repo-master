import { deepStrictEqual, equal, ok } from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test, type TestContext } from 'node:test';
import { indexerVersion } from '../src/server/indexing/index.ts';
import type { AccessMemberIdentity } from '../src/server/store/index.ts';
import { openStore } from '../src/server/store/store.ts';
import { scopedCollectionHeaderSql } from '../src/server/store/collection-summaries.ts';
import { createSelectedMergeReader, selectedMergeSql } from '../src/server/store/selected-merge.ts';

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
