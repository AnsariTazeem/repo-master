import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { createApp } from '../src/server/app.ts';
import { indexerVersion } from '../src/server/indexing/index.ts';
import { createRepositoryProofChecker } from '../src/server/jobs/repository-visibility.ts';
import { createPublicGithubClient } from '../src/server/repositories/index.ts';
import { openStore } from '../src/server/store/store.ts';
import { newVisitorId, visitorCookieName } from '../src/server/visitors/index.ts';
import { mockGithubFetch } from './support/mock-github.ts';

const collection='/api/repositories';
const owner='scoped-merge-fixture', name='selected', pair=owner+'/'+name;
const path=collection+'/'+pair+'/merges';
const before='a'.repeat(40), landed='b'.repeat(40);
const headersFor=(visitor:string)=>({cookie:visitorCookieName+'='+visitor});
type Work={statements:number;rows:number;writes:number;touches:number};
const empty=():Work=>({statements:0,rows:0,writes:0,touches:0});

/** Ordinary strict local HTTP + real SQLite over synthetic, disposable rows.
 * Explicit verification uses a controlled mock transport. No provider, Git
 * network, existing user history, or production data; this measures DB work. */
test('exact merge routes preserve response parity and do not hydrate unrelated histories or index jobs', {timeout:90_000},async t=>{
  const root=mkdtempSync(join(tmpdir(),'repo-master-scoped-merge-'));
  const dbPath=join(root,'store.sqlite');
  let work:Work|undefined;
  const prepare=DatabaseSync.prototype.prepare;
  t.mock.method(DatabaseSync.prototype,'prepare',function(this:DatabaseSync,sql:string){
    const stmt=prepare.call(this,sql);
    for(const method of ['all','get','run'] as const){
      const original=stmt[method];
      Object.defineProperty(stmt,method,{value:(...args:unknown[])=>{
        const result=Reflect.apply(original,stmt,args);
        if(work){
          work.statements++;
          if(method==='run'){
            work.writes++;
            if(sql.startsWith('UPDATE repositories SET last_used_at')){
              work.touches++;assert.equal(args[1],owner);assert.equal(args[2],name);
            }
          }else work.rows+=Array.isArray(result)?result.length:result==null?0:1;
        }
        return result;
      }});
    }
    return stmt;
  });
  t.mock.method(globalThis,'fetch',async()=>{throw new Error('External fetch is forbidden in this fixture.');});
  const store=openStore(dbPath,[],{verifiedRuntime:true});
  const seed=new DatabaseSync(dbPath);
  const shutdown:Array<()=>Promise<void>>=[];
  t.after(async()=>{for(const close of shutdown)await close();seed.close();store.close();rmSync(root,{recursive:true,force:true});});
  seed.exec('PRAGMA foreign_keys=ON');
  const repo=seed.prepare('INSERT INTO repositories(id,owner,name,default_branch,branch,status,head_revision,upstream_id,artifact_key) VALUES(?,?,?,?,?,?,?,?,?)');
  const merge=seed.prepare('INSERT INTO merges(repository_id,number,url,before,landed,basis,merged_at,status,reason,label,title,author,history_listed) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)');
  const job=seed.prepare("INSERT INTO import_jobs(repository_id,branch,merge_limit,status,max_attempts,run_after,kind,merge_number,outcome,index_version,artifact_data_epoch,progress_done,progress_total) VALUES(?,'' ,0,?,2,0,'index',?,?,?,1,?,?)");
  function addHistory(id:number,slug:string,first:number,last:number){
    for(let n=first;n<=last;n++){
      const status=n===2?'queued':n===3?'failed':n===4?'partial':'ready';
      merge.run(id,n,'https://github.com/'+owner+'/'+slug+'/pull/'+n,before,landed,'merge-commit','2026-01-01T00:00:00Z',status,
        n===3?'Fixture failure':null,n===4?'Fixture partial':null,slug+' '+n,'fixture-author',n===1?0:1);
      if(n!==2&&n!==3)job.run(id,n===4?'running':'done',n,n===4?null:'indexed',indexerVersion,n===4?1:2,2);
    }
  }
  function inWrite(body:()=>void){
    seed.exec('BEGIN IMMEDIATE');try{body();seed.exec('COMMIT');}catch(error){seed.exec('ROLLBACK');throw error;}
  }
  inWrite(()=>{repo.run(1,owner,name,'main','development','ready',landed,1001,randomUUID());addHistory(1,name,1,5);});
  const visitor=newVisitorId(), stranger=newVisitorId(), savedOther=newVisitorId();
  const binding=store.accessIdentity(owner,name)!;
  assert.ok(binding&&store.addBound(visitor,binding)&&store.addBound(savedOther,binding));
  const remote=mockGithubFetch({['/repos/'+pair]:{id:1001,owner:{login:owner},name,full_name:pair,default_branch:'main',private:false,visibility:'public'}});
  let wall=Date.now(),tick=0;
  const proof=createRepositoryProofChecker({store,github:createPublicGithubClient({fetch:remote.fetch}),now:()=>wall,monotonicNow:()=>tick,ttlMs:60_000,timeoutMs:5000,retryMs:1});
  const app=createApp({store,visitors:store,repositoryAccess:{store,checker:proof}});
  // Isolated fallback serves the same request semantics via prior full-catalog
  // lookup. It is a cost/parity control, not a supported production mode.
  const legacy={...store};
  Object.defineProperty(legacy,'memberMerge',{value:undefined});
  Object.defineProperty(legacy,'memberHistoryPage',{value:undefined});
  const baseline=createApp({store:legacy,visitors:store,repositoryAccess:{store,checker:proof}});
  shutdown.push(()=>app.close(),()=>baseline.close());
  const verify=async(client:typeof app)=>{
    const response=await client.inject({method:'POST',url:collection+'/'+pair+'/access',headers:headersFor(visitor)});
    assert.equal(response.statusCode,200,response.body);
  };
  await verify(app);await verify(baseline);
  const checkCalls=remote.calls.length;
  const read=(client:typeof app,suffix:string,identity=visitor,etag?:string,method:'GET'|'POST'='GET')=>client.inject({method,url:path+suffix,headers:{...headersFor(identity),...(etag?{'if-none-match':etag}:{})}});
  const equalResponse=async(suffix:string,method:'GET'|'POST'='GET')=>{
    const old=await read(baseline,suffix,visitor,undefined,method),current=await read(app,suffix,visitor,undefined,method);
    assert.equal(current.statusCode,old.statusCode,suffix);
    assert.deepEqual(current.json(),old.json(),suffix);
    assert.equal(current.headers['cache-control'],'private, no-store',suffix);
    assert.doesNotMatch(current.body,/artifactKey|upstreamId|membershipEpoch|repositoryId|source_checkpoint|other-fixture-\d+/);
    return current;
  };
  // Exact selection includes a direct-link PR outside history listing.
  const selected=await equalResponse('/1');
  const scope=selected.headers['x-repository-scope'];assert.ok(typeof scope==='string'&&scope.length>20);
  assert.equal(selected.statusCode,200);assert.equal(selected.json().merge.number,1);assert.equal(selected.json().merge.index.status,'indexed');
  for(const n of [2,3,4])await equalResponse('/'+n);
  assert.equal((await read(app,'/2')).json().merge.status,'queued');
  assert.equal((await read(app,'/3/status')).json().status,'failed');
  assert.equal((await read(app,'/4/status')).json().status,'indexing');
  for(const suffix of ['/inventory','/status','/overview','/view','/overview/summary','/impact','/files?path=fixture.ts']){
    await equalResponse('/1'+suffix);
    await equalResponse('/2'+suffix);
  }
  // Both summary methods retain the existing no-model fallback in this controlled test.
  await equalResponse('/1/overview/summary','POST');
  await equalResponse('/2/overview/summary','POST');
  for(const bad of ['/0','/01','/1x','/9007199254740992','/999'])assert.equal((await read(app,bad)).statusCode,404,bad);
  await equalResponse('?limit=2'); // full selected-history route
  await equalResponse('');
  for(const suffix of ['?limit=0','?limit=1.5','?limit=1&limit=2','?q=a&q=b','?cursor=!'])
    assert.equal((await equalResponse(suffix)).statusCode,400,suffix);
  const setNumber=seed.prepare('UPDATE merges SET number=? WHERE repository_id=1 AND number=?');
  setNumber.run('0x1',1);
  try {
    const malformed=await read(app,'?limit=2&q=not-found');
    assert.equal(malformed.statusCode,503,malformed.body);
    assert.deepEqual(malformed.json(),{error:'The stored pull request history could not be read. Try again.'});
  }finally{setNumber.run(1,'0x1');}
  const page=await read(app,'?limit=1');
  assert.equal(page.statusCode,200);assert.equal(page.headers['x-repository-scope'],scope);
  for(const [identity,status] of [[savedOther,503],[stranger,404]] as const){
    const denied=await read(app,'?limit=1',identity);
    assert.equal(denied.statusCode,status);assert.ok(!denied.body.includes(landed));
    assert.ok(!('merges' in denied.json()));assert.ok(!('nextCursor' in denied.json()));
  }

  function recordMax(a:Work,b:Work):Work {
    return {statements:Math.max(a.statements,b.statements),rows:Math.max(a.rows,b.rows),
      writes:Math.max(a.writes,b.writes),touches:Math.max(a.touches,b.touches)};
  }
  async function sample(label:string,client:typeof app,suffix:string,count:number){
    const expected=(await read(client,suffix)).json();
    const durations:number[]=[];let max=empty();
    const samples=process.env.REPO_MASTER_SCOPED_READ_BENCHMARK==='1'?count:3;
    for(let i=0;i<samples;i++){
      const began=performance.now();work=empty();
      let response;
      try{response=await read(client,suffix);}
      finally{durations.push(performance.now()-began);max=recordMax(max,work);work=undefined;}
      assert.equal(response.statusCode,200,response.body);
      assert.deepEqual(response.json(),expected);
    }
    durations.sort((a,b)=>a-b);
    const pct=(q:number)=>Number(durations[Math.ceil(q*durations.length)-1].toFixed(3));
    t.diagnostic(JSON.stringify({label,samples:durations.length,p50ms:pct(.5),p95ms:pct(.95),...max}));
    return max;
  }
  const few=await sample('exact-1-repo-5-merges',app,'/1',15);
  inWrite(()=>{addHistory(1,name,6,250);});
  const many=await sample('exact-1-repo-250-merges',app,'/1',15);
  await equalResponse('?limit=2');
  const pageWork=async(client:typeof app)=>{
    work=empty();
    try {
      const response=await read(client,'?limit=2&q=selected');
      assert.equal(response.statusCode,200,response.body);
      assert.equal(response.json().merges.length,2);
      assert.ok(work);
      return {...work};
    } finally {work=undefined;}
  };
  const memberPageOnly=await pageWork(app);
  // Keep the corpus small enough for deterministic local acceptance; each row
  // has an index job too, which the previous catalogue hydrated and decoded.
  inWrite(()=>{
    for(let id=2;id<=25;id++){
      const slug='other-fixture-'+id;
      repo.run(id,owner,slug,'main','main','ready',landed,1000+id,randomUUID());
      addHistory(id,slug,1,250);
    }
  });
  const large=await sample('exact-25-repos-6250-merges',app,'/1',15);
  const oldLarge=await sample('legacy-25-repos-6250-merges',baseline,'/1',15);
  await equalResponse('?limit=2');
  assert.deepEqual(await pageWork(app),memberPageOnly,'member page must not hydrate unrelated histories or jobs');
  assert.ok(memberPageOnly.rows<300&&memberPageOnly.statements<30,JSON.stringify(memberPageOnly));
  assert.ok((await pageWork(baseline)).rows>10_000);
  assert.deepEqual(few,many,'exact lookup must not hydrate other PRs of the same repo');
  assert.deepEqual(many,large,'exact lookup must not hydrate foreign repos or their index jobs');
  assert.ok(large.rows<30&&large.statements<30,JSON.stringify(large));
  assert.ok(oldLarge.rows>10_000,JSON.stringify(oldLarge));
  assert.equal(large.writes,large.touches);assert.ok(large.touches<=1);
  assert.equal(seed.prepare('SELECT count(*) AS n FROM repositories WHERE id<>1 AND last_used_at IS NOT NULL').get()?.n,0);
  assert.equal(remote.calls.length,checkCalls,'all passive reads reuse the existing exact proof');

  // Ready and pending view/status/Diff must continue to be permission fenced.
  const view=await read(app,'/1/view');
  assert.equal(view.statusCode,200);const etag=String(view.headers.etag);assert.ok(etag.startsWith('"'));
  assert.equal(view.headers['x-repository-scope'],scope);
  const unchanged=await read(app,'/1/view',visitor,etag);
  assert.equal(unchanged.statusCode,304);assert.equal(unchanged.headers['x-repository-scope'],scope);
  assert.equal((await read(app,'/1/view',savedOther,etag)).statusCode,503);
  assert.equal((await read(app,'/1/view',stranger,etag)).statusCode,404);
  // Revocation during serialization must not leak the previously selected PR,
  // even when the shared read snapshot was valid when it began.
  const racing=createApp({store,visitors:store,repositoryAccess:{store,checker:proof}});
  shutdown.push(()=>racing.close());
  let revoke=false;
  racing.addHook('preSerialization',async(_request,_reply,payload)=>{
    if(revoke){revoke=false;assert.ok(store.remove(visitor,owner,name));}
    return payload;
  });
  await verify(racing);revoke=true;
  const revoked=await read(racing,'/1');
  assert.ok([404,409,503].includes(revoked.statusCode),revoked.body);
  assert.ok(!revoked.body.includes(landed));
  assert.equal(revoked.headers['cache-control'],'private, no-store');
  assert.ok(store.addBound(visitor,binding));
  const oldMembership=await read(app,'/1');
  assert.ok([404,409,503].includes(oldMembership.statusCode),oldMembership.body);
  assert.ok(!oldMembership.body.includes(landed));
  const staleMemberPage=await read(app,'?limit=1');
  assert.ok([404,409,503].includes(staleMemberPage.statusCode),staleMemberPage.body);
  assert.ok(!staleMemberPage.body.includes(landed));
  assert.ok(!('merges' in staleMemberPage.json()));assert.ok(!('nextCursor' in staleMemberPage.json()));
  await verify(racing);revoke=true;
  const revokedPage=await read(racing,'?limit=1');
  assert.ok([404,409,503].includes(revokedPage.statusCode),revokedPage.body);
  assert.ok(!revokedPage.body.includes(landed));
  assert.ok(!('merges' in revokedPage.json()));assert.ok(!('nextCursor' in revokedPage.json()));
  assert.equal(revokedPage.headers['cache-control'],'private, no-store');
  assert.ok(store.addBound(visitor,binding));
  await verify(app);
  const proofCallsBeforeExpiry=remote.calls.length;
  wall+=60_001;tick+=60_001;
  const stale=await read(app,'/1/view',visitor,etag);
  assert.equal(stale.statusCode,503);assert.equal(stale.headers.etag,undefined);assert.ok(!stale.body.includes(landed));
  const expiredPage=await read(app,'?limit=1');
  assert.equal(expiredPage.statusCode,503);assert.equal(expiredPage.headers.etag,undefined);
  assert.ok(!expiredPage.body.includes(landed));
  assert.ok(!('merges' in expiredPage.json()));assert.ok(!('nextCursor' in expiredPage.json()));
  assert.equal(remote.calls.length,proofCallsBeforeExpiry);
});
