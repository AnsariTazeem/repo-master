import { deepStrictEqual, equal, ok } from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test, type TestContext } from 'node:test';
import type { RepositorySummaryScope } from '../src/server/repositories/catalog.ts';
import type { AccessMemberIdentity } from '../src/server/store/index.ts';
import { openStore } from '../src/server/store/store.ts';
import { scopedCollectionSummarySql } from '../src/server/store/collection-summaries.ts';

function fixture(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(),'repo-master-scoped-collections-'));
  const path = join(dir,'state.sqlite');
  const store = openStore(path,[],{verifiedRuntime:true});
  const raw = new DatabaseSync(path);
  raw.exec('PRAGMA foreign_keys=ON');
  t.after(()=>{raw.close();store.close();rmSync(dir,{recursive:true,force:true});});
  let upstreamId=1;
  const repo=(name: string, visitor='a', status='ready', branch='main')=>{
    store.enqueueImport({owner:'fixture',name,defaultBranch:'main',branch,upstreamId:upstreamId++},1);
    const binding=store.accessIdentity('fixture',name)!;
    const member=store.addBoundReceipt(visitor,binding)!;
    ok(member);
    raw.prepare("UPDATE repositories SET status=?,head_revision=? WHERE id=?").run(status,'a'.repeat(40),member.repositoryId);
    return member;
  };
  const read=(visitorId:string,...members:RepositorySummaryScope['members'])=>store.repositorySummaries({visitorId,members});
  const cursor=(member:AccessMemberIdentity,branch:string,exhausted:number)=>{
    raw.prepare('INSERT INTO import_cursors(repository_id,branch,exhausted) VALUES(?,?,?)')
      .run(member.repositoryId,branch,exhausted);
  };
  const merge=(member:AccessMemberIdentity,number:number,status:string)=>{
    raw.prepare('INSERT INTO merges(repository_id,number,url,before,landed,status,title) VALUES(?,?,?,?,?,?,?)')
      .run(member.repositoryId,number,'https://example.test/pr/'+number,'b'.repeat(40),'c'.repeat(40),status,'not a summary field');
  };
  return {store,raw,repo,read,cursor,merge};
}

test('header-only collection projection is scoped, sorted, read-only and keeps active merge counters',t=>{
  const f=fixture(t);
  const z=f.repo('Zulu','a','browsable','develop'), a=f.repo('Alpha','a','queued');
  const other=f.repo('Unrelated','b','browsable');
  const shared=f.repo('Shared','a');
  ok(f.store.addBound('b',shared));
  const before=f.raw.prepare('PRAGMA data_version').get()!.data_version;
  f.merge(z,1,'ready');f.merge(z,2,'partial');f.merge(z,3,'failed');f.merge(z,4,'importing');f.merge(z,5,'queued');
  f.merge(a,1,'ready');f.merge(other,1,'ready');f.merge(shared,2,'ready');
  const projected=f.read('a',z,a,other,shared,z);
  deepStrictEqual(projected.map(x=>x.name),['Alpha','Shared','Zulu']);
  const header=projected[2];
  deepStrictEqual(header.mergeProgress,{done:3,total:5});
  equal(header.branch,'develop');equal(header.defaultBranch,'main');equal(header.status,'browsable');
  equal(header.headRevision,'a'.repeat(40));
  equal(projected[0].mergeProgress,undefined); equal(projected[1].mergeProgress,undefined);
  equal(header.artifactKey,z.artifactKey);
  ok(!Object.keys(header).includes('artifactKey'));
  for(const item of projected){
    ok(!('merges' in item));ok(!('membershipEpoch' in item));ok(!('repositoryId' in item));
    ok(!JSON.stringify(item).includes('not a summary field'));
  }
  equal(f.read('b',shared).length,0,'another visitor cannot use this member epoch, even for a shared repository');
  const bMember=f.store.memberIdentity('b',shared.owner,shared.name)!;
  deepStrictEqual(f.read('b',bMember).map(x=>x.name),['Shared']);
  deepStrictEqual(f.read('a'),[]);
  deepStrictEqual(f.read('unrecorded',z),[]);
  deepStrictEqual(f.read('a',a).map(x=>x.name),['Alpha']);
  equal(f.raw.prepare('PRAGMA data_version').get()!.data_version,before,'read did not write through Store connection');
});

test('captured metadata must match current exact membership, generation and canonical name',t=>{
  const f=fixture(t), old=f.repo('MixedCase');
  for(const wrong of [
    {...old,repositoryId:old.repositoryId+1},{...old,upstreamId:old.upstreamId+1},{...old,artifactKey:randomUUID()},
    {...old,membershipEpoch:old.membershipEpoch+1},{...old,name:'mixedcase'},{...old,owner:'Fixture'},
  ]) deepStrictEqual(f.read('a',wrong),[]);
  ok(f.store.remove('a',old.owner,old.name));
  const reopened=f.store.addBoundReceipt('a',old)!;
  ok(reopened.membershipEpoch!==old.membershipEpoch);
  deepStrictEqual(f.read('a',old),[]);equal(f.read('a',reopened).length,1);
  // A separately removed membership row or altered intent must not be read.
  f.raw.prepare('DELETE FROM collection_entries WHERE visitor_id=? AND repository_id=?').run('a',old.repositoryId);
  deepStrictEqual(f.read('a',reopened),[]);ok(f.store.addBound('a',old));
  const rejoined=f.store.memberIdentity('a',old.owner,old.name)!;
  equal(f.read('a',rejoined).length,1);
  equal(f.store.retireIdentity(old.repositoryId,old.artifactKey),true);
  deepStrictEqual(f.read('a',rejoined),[]);
  const fresh=f.repo('MixedCase');
  ok(fresh.artifactKey!==old.artifactKey);
  deepStrictEqual(f.read('a',old,reopened,rejoined),[]);
  deepStrictEqual(f.read('a',fresh).map(x=>x.artifactKey),[fresh.artifactKey]);
});

test('schema-25 branch cursor headers match the released full catalogue', t=>{
  const f=fixture(t);
  const absent=f.repo('absent'), complete=f.repo('complete'), more=f.repo('more','a','ready','develop');
  const unrelated=f.repo('unrelated','a','ready','develop');
  f.cursor(complete,'main',1); f.cursor(more,'develop',0); f.cursor(unrelated,'main',0);
  const rows=f.read('a',absent,complete,more,unrelated);
  const expected=f.store.repositories();
  for(const row of rows) equal(row.olderAvailable,expected.find(x=>x.name===row.name)!.olderAvailable);
  deepStrictEqual(rows.map(x=>[x.name,x.olderAvailable]),[
    ['absent',undefined],['complete',undefined],['more',true],['unrelated',undefined],
  ]);
});

test('summary SQL seeks only captured members; no import jobs or foreign catalogue scan',t=>{
  const f=fixture(t),member=f.repo('selected');
  const tuple=[member.membershipEpoch,member.repositoryId,member.upstreamId,member.artifactKey,member.owner,member.name];
  const plan=f.raw.prepare('EXPLAIN QUERY PLAN '+scopedCollectionSummarySql).all(JSON.stringify([tuple]),'a')
    .map(row=>String(row.detail));
  t.diagnostic(plan.join('\n'));
  ok(plan.some(line=>/SEARCH s USING INTEGER PRIMARY KEY/.test(line)));
  ok(plan.some(line=>/SEARCH r USING INTEGER PRIMARY KEY/.test(line)));
  ok(plan.some(line=>/SEARCH e USING.*INDEX/.test(line)));
  ok(plan.filter(line=>/SEARCH m USING/.test(line)).length===2);
  ok(plan.every(line=>!/^SCAN (s|r|e|m|c|h|a)\b/.test(line)));
  ok(!/(import_jobs|index_job_checkpoints|graph_snapshots)/.test(scopedCollectionSummarySql));
});
