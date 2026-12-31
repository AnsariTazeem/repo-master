import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { createApp } from '../src/server/app.ts';
import { createRepositoryProofChecker } from '../src/server/jobs/repository-visibility.ts';
import { createPublicGithubClient } from '../src/server/repositories/index.ts';
import { isUsable } from '../src/server/merges/index.ts';
import { openStore } from '../src/server/store/store.ts';
import { memberRevisionSql } from '../src/server/store/member-revision.ts';
import { newVisitorId, visitorCookieName } from '../src/server/visitors/index.ts';
import { mockGithubFetch } from './support/mock-github.ts';
import { indexerVersion } from '../src/server/indexing/index.ts';

const owner='tree-scope-fixture',name='selected',pair=owner+'/'+name,address='/api/repositories/'+pair;
const pin=(n:number,width=40)=>n.toString(16).padStart(width,'0');
const head=pin(1),readyBefore=pin(2),readyLanded=pin(3),partialBefore=pin(4),partialLanded=pin(5);
const queued=pin(6),importing=pin(7),failed=pin(8),directBefore=pin(9),directLanded=pin(10);
const foreign=pin(11),unlisted=pin(12),shared=pin(13),sha256Pin=pin(14,64),nextHead=pin(15),casePin='a'.repeat(40);
const cookie=(id:string)=>({cookie:visitorCookieName+'='+id});
type Work={statements:number;rows:number;writes:number;touches:number;historyHydrations:number;indexHydrations:number;pinQueries:number};
const empty=():Work=>({statements:0,rows:0,writes:0,touches:0,historyHydrations:0,indexHydrations:0,pinQueries:0});

/** Real strict HTTP and disposable SQLite. Only an explicit controlled public
 * proof; no checkout/native Git or provider work. Existing native revision
 * HTTP tests independently cover successful tree reads/ordering and stale
 * warmed data. Returned rows here are observed SQL results, not B-tree visits. */
test('strict Tree exact member revision lookup preserves catalogue and error semantics without unrelated hydration',{timeout:90_000},async t=>{
  const root=mkdtempSync(join(tmpdir(),'repo-master-tree-member-')),dbPath=join(root,'state.sqlite');
  let work:Work|undefined,beforePinQuery:(()=>void)|undefined;
  const prepare=DatabaseSync.prototype.prepare;
  t.mock.method(DatabaseSync.prototype,'prepare',function(this:DatabaseSync,sql:string){
    const stmt=prepare.call(this,sql);
    for(const method of ['all','get','run'] as const){
      const original=stmt[method];
      Object.defineProperty(stmt,method,{value:(...args:unknown[])=>{
        if(sql===memberRevisionSql&&method==='get'&&beforePinQuery){const hook=beforePinQuery;beforePinQuery=undefined;hook();}
        const result=Reflect.apply(original,stmt,args);
        if(work){
          work.statements++;
          if(method==='run'){
            work.writes++;
            if(sql.startsWith('UPDATE repositories SET last_used_at')){
              work.touches++;assert.equal(args[1],owner);assert.equal(args[2],name);
            }
          }else work.rows+=Array.isArray(result)?result.length:result==null?0:1;
          if(sql.startsWith('SELECT number, url, before, landed'))work.historyHydrations++;
          if(sql.startsWith('SELECT merge_number, status, outcome'))work.indexHydrations++;
          if(sql===memberRevisionSql)work.pinQueries++;
        }
        return result;
      }});
    }
    return stmt;
  });
  t.mock.method(globalThis,'fetch',async()=>{throw new Error('External fetch is forbidden in this fixture.');});
  const store=openStore(dbPath,[],{verifiedRuntime:true}),seed=new DatabaseSync(dbPath);
  const shutdown:Array<()=>Promise<void>>=[];
  t.after(async()=>{for(const close of shutdown)await close();seed.close();store.close();rmSync(root,{recursive:true,force:true});});
  seed.exec('PRAGMA foreign_keys=ON');
  const insertRepo=seed.prepare('INSERT INTO repositories(id,owner,name,default_branch,branch,status,head_revision,upstream_id,artifact_key) VALUES(?,?,?,?,?,?,?,?,?)');
  const insertMerge=seed.prepare('INSERT INTO merges(repository_id,number,url,before,landed,status,history_listed) VALUES(?,?,?,?,?,?,?)');
  const insertIndex=seed.prepare("INSERT INTO import_jobs(repository_id,branch,merge_limit,status,max_attempts,run_after,kind,merge_number,outcome,index_version,artifact_data_epoch) VALUES(?,'',0,'done',2,0,'index',?,'indexed',?,1)");
  const add=(id:number,n:number,before:string,landed:string,status='ready',listed=1)=>{
    insertMerge.run(id,n,'https://github.com/'+owner+'/'+(id===1?name:'other-'+id)+'/pull/'+n,before,landed,status,listed);
    insertIndex.run(id,n,indexerVersion);
  };
  function write(body:()=>void){
    seed.exec('BEGIN IMMEDIATE');
    try{body();seed.exec('COMMIT');}catch(error){seed.exec('ROLLBACK');throw error;}
  }
  write(()=>{
    insertRepo.run(1,owner,name,'main','topic','browsable',head,1001,randomUUID());
    add(1,1,readyBefore,readyLanded);
    add(1,2,partialBefore,partialLanded,'partial');
    add(1,3,queued,shared,'queued');
    add(1,4,importing,pin(101),'importing');
    add(1,5,failed,pin(102),'failed');
    add(1,6,shared,pin(103));
    add(1,7,'HEAD',pin(104)); // malformed stored pin cannot authorize a Git ref
    add(1,8,sha256Pin,pin(105,64),'partial');
    add(1,9,casePin.toUpperCase(),pin(106));
    for(let n=10;n<250;n++)add(1,n,pin(10000+n),pin(20000+n));
    add(1,250,directBefore,directLanded,'ready',0);
  });
  const visitor=newVisitorId(),other=newVisitorId(),stranger=newVisitorId();
  const binding=store.accessIdentity(owner,name)!;
  assert.ok(binding&&store.addBound(visitor,binding)&&store.addBound(other,binding));
  const member=store.memberIdentity(visitor,owner,name)!;
  const scope={visitorId:visitor,member};
  const remote=mockGithubFetch({['/repos/'+pair]:{id:1001,owner:{login:owner},name,full_name:pair,
    default_branch:'main',private:false,visibility:'public'}});
  let wall=Date.now(),tick=0;
  const checker=createRepositoryProofChecker({store,github:createPublicGithubClient({fetch:remote.fetch}),
    now:()=>wall,monotonicNow:()=>tick,ttlMs:60_000,timeoutMs:5000,retryMs:1});
  const app=createApp({store,visitors:store,repositoryAccess:{store,checker}});
  // Same DB/app behavior; remove only the new optional reader to exercise the
  // previous strict full-catalogue path as a controlled local comparison.
  const legacy={...store};Object.defineProperty(legacy,'memberRevision',{value:undefined});
  const baseline=createApp({store:legacy,visitors:store,repositoryAccess:{store,checker}});
  shutdown.push(()=>app.close(),()=>baseline.close());
  for(const client of [app,baseline]){
    const grant=await client.inject({method:'POST',url:address+'/access',headers:cookie(visitor)});
    assert.equal(grant.statusCode,200,grant.body);
  }
  const proofReads=remote.calls.length;
  const read=(client:typeof app,query:string,identity=visitor,method:'GET'|'HEAD'='GET',etag?:string)=>
    client.inject({method,url:address+'/tree'+query,headers:{...cookie(identity),...(etag?{'if-none-match':etag}:{})}});
  const q=(revision:string,extra='')=>'?revision='+encodeURIComponent(revision)+extra;
  async function parity(query:string,status:number,identity=visitor,method:'GET'|'HEAD'='GET',etag?:string){
    const old=await read(baseline,query,identity,method,etag),now=await read(app,query,identity,method,etag);
    assert.equal(old.statusCode,status,old.body);assert.equal(now.statusCode,old.statusCode,now.body);
    assert.equal(now.body,old.body);
    assert.equal(now.headers['cache-control'],old.headers['cache-control']);
    assert.equal(now.headers.etag,old.headers.etag);
    assert.equal(Boolean(now.headers['x-repository-scope']),Boolean(old.headers['x-repository-scope']));
    assert.doesNotMatch(now.body,/artifactKey|upstreamId|membershipEpoch|repositoryId|other-\d+/);
    return now;
  }
  for(const revision of [head,readyBefore,readyLanded,partialBefore,partialLanded,directBefore,directLanded,shared,sha256Pin]){
    const r=await parity(q(revision),503);assert.deepEqual(r.json(),{error:'No local Git data is available for '+pair+'.'});
  }
  for(const revision of [queued,importing,failed,foreign,unlisted,casePin,pin(1000,64)]){
    const r=await parity(q(revision),404);assert.deepEqual(r.json(),{error:'Unknown revision'});
  }
  for(const revision of ['HEAD',head.slice(0,12),casePin.toUpperCase(),head+'x']){
    const r=await parity(q(revision),400);assert.deepEqual(r.json(),{error:'The revision must be a full lowercase commit ID'});
  }
  for(const query of ['',q(head,'&path=..%2Fx'),'?revision=main&revision=HEAD'])
    await parity(query,400);
  await parity(q(head),404,stranger);await parity(q(head),503,other);
  await parity(q(unlisted),404,visitor,'HEAD','"old-fixture"');
  await parity(q(unlisted),404,visitor,'GET','"old-fixture"');

  // Compare every chosen pin to the real old decoded catalogue predicate.
  const full=store.repositories().find(r=>r.owner===owner&&r.name===name)!;
  for(const revision of [head,readyBefore,readyLanded,partialBefore,partialLanded,directBefore,directLanded,shared,sha256Pin,
    queued,importing,failed,unlisted,nextHead,foreign,casePin]){
    const selected=store.memberRevision(scope,revision)!;
    assert.equal(selected.catalogued,full.headRevision===revision||full.merges.some(m=>isUsable(m)&&(m.before===revision||m.landed===revision)));
    assert.equal(selected.revision,revision);assert.equal(selected.repository.artifactKey,member.artifactKey);
    assert.ok(!('merges' in selected.repository)&&!('mergeProgress' in selected.repository));
    assert.ok(!JSON.stringify(selected).includes(member.artifactKey));
  }
  // A writer commits after the member header established its read snapshot.
  const setStatus=seed.prepare('UPDATE merges SET status=? WHERE repository_id=1 AND number=1');
  beforePinQuery=()=>{setStatus.run('failed');};
  assert.equal(store.memberRevision(scope,readyBefore)?.catalogued,true,'one captured read snapshot');
  assert.equal(beforePinQuery,undefined);assert.equal(store.memberRevision(scope,readyBefore)?.catalogued,false);
  setStatus.run('ready');
  assert.equal(store.memberRevision(scope,'HEAD')?.catalogued,false);
  assert.equal(store.memberRevision(scope,undefined)?.catalogued,false);
  assert.equal(store.memberRevision({...scope,visitorId:stranger},head),undefined);
  assert.equal(store.memberRevision({...scope,member:{...member,membershipEpoch:member.membershipEpoch+1}},head),undefined);
  assert.equal(store.memberRevision({...scope,member:{...member,name:member.name.toUpperCase()}},head),undefined);
  assert.equal(store.memberRevision({...scope,member:{...member,artifactKey:randomUUID()}},head),undefined);
  const plan=seed.prepare('EXPLAIN QUERY PLAN '+memberRevisionSql).all(member.repositoryId,directLanded,directLanded).map(x=>String(x.detail));
  assert.ok(plan.some(x=>/SEARCH m USING .*\(repository_id=\?\)/.test(x)),plan.join(' | '));
  assert.ok(!plan.some(x=>/^SCAN m\b/.test(x)),plan.join(' | '));
  t.diagnostic('member revision query: '+plan.join(' | '));

  // Each package-file page needs exactly the same scoped header and pin.
  const readFiles=(client:typeof app,revision:string)=>client.inject({
    url:address+'/map/files'+q(revision,'&package=pkg'),headers:cookie(visitor)});
  async function sampledFiles(client:typeof app,revision:string,status:number){
    work=empty();try{
      const response=await readFiles(client,revision);
      assert.equal(response.statusCode,status,response.body);
      assert.equal(response.headers['cache-control'],'private, no-store');
      assert.ok(response.headers['x-repository-scope']);
      assert.equal(work.touches,1);
      return {body:response.body,work:{...work}};
    }finally{work=undefined;}
  }
  async function filesParity(revision:string,status:number){
    const old=await sampledFiles(baseline,revision,status),current=await sampledFiles(app,revision,status);
    assert.equal(current.body,old.body);
    assert.equal(current.work.historyHydrations,0,'package file pages must not hydrate catalogue histories');
    assert.equal(current.work.indexHydrations,0);
    assert.equal(current.work.writes,old.work.writes);
    assert.ok(old.work.historyHydrations>=1&&old.work.indexHydrations>=1);
    return {old:old.work,current:current.work};
  }
  const smallFilesHead=await filesParity(head,503);
  const smallFilesPr=await filesParity(directLanded,503);
  const smallFilesMiss=await filesParity(unlisted,404);
  assert.equal(smallFilesHead.current.pinQueries,0);
  assert.equal(smallFilesPr.current.pinQueries,1);
  assert.equal(smallFilesMiss.current.pinQueries,1);
  await filesParity('HEAD',400);

  // Current strict path does not hydrate globally, even if a scoped result
  // disappears. Baseline retains its previously captured old function only.
  store.repositories=()=>{throw new Error('Tree must not hydrate the full catalogue');};
  const originalReader=store.memberRevision;
  store.memberRevision=()=>undefined;
  try {
    const denied=await read(app,q(head));assert.equal(denied.statusCode,404,denied.body);
    assert.deepEqual(denied.json(),{error:'Unknown repository'});
    work=empty();try{
      const deniedFiles=await readFiles(app,head);
      assert.equal(deniedFiles.statusCode,404,deniedFiles.body);
      assert.deepEqual(deniedFiles.json(),{error:'Unknown repository'});
      assert.equal(work.touches,0);assert.equal(work.historyHydrations,0);
    }finally{work=undefined;}
  }finally{store.memberRevision=originalReader;}

  async function sampled(client:typeof app,query:string,status:number):Promise<Work>{
    work=empty();try{
      const response=await read(client,query);assert.equal(response.statusCode,status,response.body);
      assert.equal(work.touches,1);
      return {...work};
    }finally{work=undefined;}
  }
  const max=(samples:readonly Work[]):Work=>{
    const v=empty();for(const sample of samples)for(const key of Object.keys(v) as (keyof Work)[])v[key]=Math.max(v[key],sample[key]);return v;
  };
  async function abba(label:string,query:string,status:number){
    // Alternating same exact request and real Store response, no timing claim.
    const a1=await sampled(baseline,query,status),b1=await sampled(app,query,status);
    const b2=await sampled(app,query,status),a2=await sampled(baseline,query,status);
    const old=max([a1,a2]),current=max([b1,b2]);
    assert.equal(current.historyHydrations,0);assert.equal(current.indexHydrations,0);
    assert.equal(current.writes,old.writes);assert.equal(current.touches,old.touches);
    assert.ok(old.historyHydrations>=1&&old.indexHydrations>=1);
    t.diagnostic(JSON.stringify({label,old,current,meaning:'Observed SQLite results/statements; not internal row visits'}));
    return {old,current};
  }
  const smallHead=await abba('1-repository/250-PR HEAD',q(head),503);
  const smallPr=await abba('1-repository/250-PR late direct pin',q(directLanded),503);
  const smallMiss=await abba('1-repository/250-PR miss',q(unlisted),404);
  assert.equal(smallHead.current.pinQueries,0);
  assert.equal(smallPr.current.pinQueries,1);assert.equal(smallMiss.current.pinQueries,1);
  write(()=>{
    for(let id=2;id<=25;id++){
      insertRepo.run(id,owner,'other-'+id,'main','main','ready',foreign,1000+id,randomUUID());
      for(let n=1;n<=250;n++)add(id,n,foreign,pin(30000+id*1000+n));
    }
  });
  const largeHead=await abba('25 repositories/6250 PR HEAD',q(head),503);
  const largePr=await abba('25 repositories/6250 PR late direct pin',q(directLanded),503);
  const largeMiss=await abba('25 repositories/6250 PR other-repository pin',q(foreign),404);
  for(const [small,large] of [[smallHead,largeHead],[smallPr,largePr],[smallMiss,largeMiss]]){
    assert.deepEqual(large.current,small.current);
    assert.ok(large.old.rows>12000&&small.old.rows>=500);
    assert.ok(large.current.rows<=24&&large.current.statements<=24,JSON.stringify(large.current));
  }
  const largeFilesHead=await filesParity(head,503);
  const largeFilesPr=await filesParity(directLanded,503);
  const largeFilesMiss=await filesParity(foreign,404);
  for(const [small,large] of [[smallFilesHead,largeFilesHead],[smallFilesPr,largeFilesPr],[smallFilesMiss,largeFilesMiss]]){
    assert.deepEqual(large.current,small.current);
    assert.ok(large.old.rows>12000&&small.old.rows>=500);
    assert.ok(large.current.rows<=24&&large.current.statements<=24,JSON.stringify(large.current));
  }

  // Head replacement does not bless old cached/current-local OIDs; direct
  // history pins still authorized exactly under the released semantics.
  store.setBrowsable(member.repositoryId,nextHead);
  await parity(q(head),404);await parity(q(nextHead),503);await parity(q(directLanded),503);
  assert.equal(remote.calls.length,proofReads,'passive Tree must not renew proof or contact upstream');
  tick+=60_001;wall+=60_001;await parity(q(nextHead),503);
  assert.equal(remote.calls.length,proofReads);
  assert.ok(store.remove(visitor,owner,name));
  assert.equal(store.memberRevision(scope,nextHead),undefined);
  assert.equal((await read(app,q(nextHead))).statusCode,404);
});
