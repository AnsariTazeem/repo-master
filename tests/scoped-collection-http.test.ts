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
import { openStore } from '../src/server/store/store.ts';
import { newVisitorId, visitorCookieName } from '../src/server/visitors/index.ts';
import { mockGithubFetch } from './support/mock-github.ts';

const url = '/api/repositories';
const owner = 'collection-fixture';
const primary = 'visible';
const before = 'b'.repeat(40);
const head = 'a'.repeat(40);
const branch = 'development';
const cookie = (id: string) => ({ cookie: visitorCookieName+'='+id });
const pair = owner+'/'+primary;
type Receipt = { statements:number; returnedRows:number; writes:number; historyHydrations:number };
const emptyReceipt = (): Receipt => ({statements:0,returnedRows:0,writes:0,historyHydrations:0});

/** Local disposable synthetic metadata fixture. The HTTP, SQLite, strict membership
 * and explicit proof paths are the real app; no actual GitHub/provider or Git IO.
 * Query statements/returned rows are observed at node:sqlite, not guessed from time.
 * Returned row counts do not measure internal SQLite B-tree visits. */
test('strict collection projection is exact, passive, and independent of unrelated histories', {timeout:90_000}, async t=>{
  const dir=mkdtempSync(join(tmpdir(),'repo-master-scoped-collection-'));
  const dbPath=join(dir,'catalog.sqlite');
  let receipt: Receipt | undefined;
  const prepare=DatabaseSync.prototype.prepare;
  t.mock.method(DatabaseSync.prototype,'prepare',function(this: DatabaseSync,sql:string){
    const statement=prepare.call(this,sql);
    for (const method of ['all','get','run'] as const) {
      const original=statement[method];
      Object.defineProperty(statement,method,{value:(...args:unknown[])=>{
        const result=Reflect.apply(original,statement,args);
        if(receipt) {
          receipt.statements++;
          if(method==='run')receipt.writes++;
          else receipt.returnedRows+=Array.isArray(result)?result.length:result==null?0:1;
          if (/SELECT number, url, before, landed|source_checkpoint,c.status AS source_status/.test(sql))receipt.historyHydrations++;
        }
        return result;
      }});
    }
    return statement;
  });
  t.mock.method(globalThis,'fetch',async()=>{throw new Error('External fetch is forbidden in the collection fixture.');});
  const store=openStore(dbPath,[],{verifiedRuntime:true});
  const seed=new DatabaseSync(dbPath);
  seed.exec('PRAGMA foreign_keys=ON');
  const visitor=newVisitorId(), other=newVisitorId(), stranger=newVisitorId();
  const routes:Record<string,unknown>={
    ['/repos/'+pair]:{id:1001,owner:{login:owner},name:primary,full_name:pair,default_branch:'main',private:false,visibility:'public'},
  };
  const anonymous=mockGithubFetch(routes);
  let clock=Date.now(), tick=0;
  const proof=createRepositoryProofChecker({store,github:createPublicGithubClient({fetch:anonymous.fetch}),
    now:()=>clock,monotonicNow:()=>tick,ttlMs:60_000,timeoutMs:5000,retryMs:1});
  const app=createApp({store,visitors:store,repositoryAccess:{store,checker:proof}});
  // Exercise the legacy full-catalog compatibility path as an isolated cost
  // control with the same real Store and response logic. Not a deployment mode.
  const legacy={...store};
  Object.defineProperty(legacy,'repositorySummaries',{value:undefined});
  const baseline=createApp({store:legacy,visitors:store,repositoryAccess:{store,checker:proof}});
  t.after(async()=>{
    await app.close(); await baseline.close(); seed.close(); store.close();
    rmSync(dir,{recursive:true,force:true});
  });
  const insertRepo=seed.prepare('INSERT INTO repositories(id,owner,name,default_branch,branch,status,head_revision,upstream_id,artifact_key) VALUES(?,?,?,?,?,?,?,?,?)');
  const insertMerge=seed.prepare('INSERT INTO merges(repository_id,number,url,before,landed,status,title,author) VALUES(?,?,?,?,?,?,?,?)');
  function addFixture(first:number,last:number) {
    seed.exec('BEGIN IMMEDIATE');
    try {
      for(let id=first;id<=last;id++) {
        const name=id===1?primary:'unrelated-'+id;
        insertRepo.run(id,owner,name,'main',id===1?branch:'main',id===1?'browsable':'ready',head,1000+id,randomUUID());
        for(let number=1;number<=250;number++) {
          const status=number%5===0?'queued':number%7===0?'partial':number%11===0?'failed':'ready';
          insertMerge.run(id,number,'https://github.com/'+owner+'/'+name+'/pull/'+number,before,head,status,'Fixture '+name+' '+number,'fixture-author');
        }
      }
      seed.exec('COMMIT');
    } catch(error) {seed.exec('ROLLBACK');throw error;}
  }
  addFixture(1,1);
  const binding=store.accessIdentity(owner,primary)!;
  assert.ok(binding && store.addBound(visitor,binding));
  const verify=async(client:typeof app,id:string,address=pair)=>{
    const response=await client.inject({method:'POST',url:url+'/'+address+'/access',headers:cookie(id)});
    assert.equal(response.statusCode,200,response.body);
  };
  const read=(client:typeof app,id:string)=>client.inject({url,headers:cookie(id)});
  const noInternal=(text:string)=>assert.doesNotMatch(text,/artifactKey|upstreamId|membershipEpoch|repositoryId|fixture-author|unrelated-\d+|source_checkpoint/);
  const checkEmpty=async(id:string,expectedSaved=0)=>{
    receipt=emptyReceipt();
    let response;
    try {response=await read(app,id);}
    finally {assert.equal(receipt.writes,0);assert.equal(receipt.historyHydrations,0);assert.ok(receipt.statements<=3,JSON.stringify(receipt));receipt=undefined;}
    assert.equal(response.statusCode,200,response.body);
    assert.equal(response.headers['cache-control'],'private, no-store');
    assert.deepEqual(response.json().repositories,[]);
    assert.equal(response.json().savedAddresses.length,expectedSaved);
  };
  await checkEmpty(stranger);
  await checkEmpty(visitor,1);
  assert.equal(anonymous.calls.length,0,'passive empty/open-required collections must not acquire proof');
  await verify(app,visitor);await verify(baseline,visitor);
  const comparable=(response:Awaited<ReturnType<typeof read>>)=>{
    assert.equal(response.statusCode,200,response.body);
    assert.equal(response.headers['cache-control'],'private, no-store');
    noInternal(response.body);
    const body=response.json();
    assert.equal(body.repositories.length,1);
    const {accessRemainingMs,accessScope,...summary}=body.repositories[0];
    assert.ok(typeof accessScope==='string'&&accessScope.length>20);
    assert.equal(response.headers['x-repository-scope'],accessScope,'sole response scope must bind the same captured membership as its summary');
    assert.ok(accessRemainingMs>0&&accessRemainingMs<=60_000);
    return {summary,savedAddresses:body.savedAddresses};
  };
  const expected={summary:{id:pair,owner,name:primary,defaultBranch:'main',branch,status:'browsable',
    headRevision:head,mergeProgress:{done:200,total:250}},savedAddresses:[]};
  assert.deepEqual(comparable(await read(app,visitor)),expected);
  assert.deepEqual(comparable(await read(baseline,visitor)),expected);
  const proofsBefore=anonymous.calls.length;

  async function sample(label:string,client:typeof app,sampleCount:number) {
    // No timing threshold on a shared laptop; deterministic SQL work bounds
    // are the correctness/performance gate. Measured inject times are diagnostic.
    for(let i=0;i<3;i++)comparable(await read(client,visitor));
    const elapsed:number[]=[];
    // These reads share the same already-verified member and active lease.
    // No stability assertion crosses an explicit verification/reopen or proof renewal.
    let repeatedScope:string|undefined;
    let maximum=emptyReceipt();
    for(let i=0;i<sampleCount;i++) {
      const began=performance.now();receipt=emptyReceipt();
      let response;
      try {response=await read(client,visitor);}
      finally {
        elapsed.push(performance.now()-began);
        const r=receipt;
        maximum={statements:Math.max(maximum.statements,r.statements),returnedRows:Math.max(maximum.returnedRows,r.returnedRows),
          writes:Math.max(maximum.writes,r.writes),historyHydrations:Math.max(maximum.historyHydrations,r.historyHydrations)};
        receipt=undefined;
      }
      assert.deepEqual(comparable(response),expected);
      const scope=response.json().repositories[0].accessScope as string;
      if(repeatedScope===undefined)repeatedScope=scope;
      else assert.equal(scope,repeatedScope,'passive reads must retain the same active original lease');
    }
    elapsed.sort((a,b)=>a-b);
    const pct=(q:number)=>Number(elapsed[Math.ceil(q*elapsed.length)-1].toFixed(3));
    t.diagnostic(JSON.stringify({label,samples:elapsed.length,p50ms:pct(.5),p95ms:pct(.95),...maximum}));
    assert.equal(maximum.writes,0,'passive collection reads must not update recency or membership');
    return maximum;
  }

  // The released catalogue runs its full merge-history SELECT exactly once
  // for each identity-unblocked repository. The independent index-status
  // query is not a second history hydration under the instrument's regex.
  const legacyCatalogueSize=()=>Number(seed.prepare('SELECT count(*) AS count FROM repositories WHERE identity_blocked=0').get()!.count);
  const smallLegacyRepositories=legacyCatalogueSize();
  assert.equal(smallLegacyRepositories,1);
  const small=await sample('scoped-1-repository',app,20);
  const oldSmall=await sample('legacy-full-1-repository',baseline,20);
  addFixture(2,50);
  const unrelated=store.accessIdentity(owner,'unrelated-2')!;
  assert.ok(store.addBound(other,unrelated));
  const largeLegacyRepositories=legacyCatalogueSize();
  assert.equal(largeLegacyRepositories,50);
  const large=await sample('scoped-50-repositories',app,20);
  const oldLarge=await sample('legacy-full-50-repositories',baseline,20);
  assert.deepEqual(large,small,'unrelated histories must not increase returned DB rows or execution count');
  assert.equal(large.historyHydrations,0);
  assert.ok(large.returnedRows<=12 && large.statements<=12,JSON.stringify(large));
  assert.ok(oldLarge.returnedRows>12_000);
  assert.equal(oldLarge.historyHydrations,largeLegacyRepositories,'legacy catalogue hydrates each admitted repository history');
  assert.ok(oldSmall.returnedRows>=250);
  assert.equal(oldSmall.historyHydrations,smallLegacyRepositories,'legacy catalogue hydrates the one repository history');
  assert.equal(anonymous.calls.length,proofsBefore,'collection refresh must not acquire proof');

  // The original HTTP proof fence stays indispensable even with SQL scoping.
  await checkEmpty(other,1);await checkEmpty(stranger);
  // A caller can legitimately have multiple current original member leases.
  // Other visitors, saved-but-unverified members, and unrelated metadata stay
  // out of that projection; no single response-wide scope represents two leases.
  for(const id of [3,4,5]){
    const name='unrelated-'+id,address=owner+'/'+name;
    const member=store.accessIdentity(owner,name)!;
    assert.ok(member&&store.addBound(stranger,member));
    routes['/repos/'+address]={id:1000+id,owner:{login:owner},name,full_name:address,default_branch:'main',private:false,visibility:'public'};
  }
  await verify(app,stranger,owner+'/unrelated-3');
  await verify(app,stranger,owner+'/unrelated-4');
  const multiProofCalls=anonymous.calls.length;
  const multiRead=async()=>{
    receipt=emptyReceipt();
    let response;
    try {response=await read(app,stranger);}
    finally {
      assert.equal(receipt.writes,0);assert.equal(receipt.historyHydrations,0);
      assert.ok(receipt.statements<=24,JSON.stringify(receipt));
      assert.ok(receipt.returnedRows<=24,JSON.stringify(receipt));
      receipt=undefined;
    }
    assert.equal(response.statusCode,200,response.body);
    assert.equal(response.headers['cache-control'],'private, no-store');
    assert.equal(response.headers['x-repository-scope'],undefined,'multiple original members have separate body scopes');
    assert.doesNotMatch(response.body,/artifactKey|upstreamId|membershipEpoch|repositoryId|fixture-author|source_checkpoint/);
    const body=response.json();
    assert.deepEqual(body.repositories.map((row:{id:string})=>row.id),[owner+'/unrelated-3',owner+'/unrelated-4']);
    assert.deepEqual(body.savedAddresses.map((row:{owner:string;name:string;state:string})=>[row.owner,row.name,row.state]),[[owner,'unrelated-5','needs-verification']]);
    const scopes=body.repositories.map((row:{accessScope:string;accessRemainingMs:number})=>{
      assert.ok(typeof row.accessScope==='string'&&row.accessScope.length>20);
      assert.ok(row.accessRemainingMs>0&&row.accessRemainingMs<=60_000);
      return row.accessScope;
    });
    assert.equal(new Set(scopes).size,2,'each original member retains its own scope');
    return scopes;
  };
  const multiScopes=await multiRead();
  assert.deepEqual(await multiRead(),multiScopes,'same active original leases persist across passive repeated reads');
  assert.equal(anonymous.calls.length,multiProofCalls);
  await checkEmpty(other,1);
  // The original member in the single-member visitor is still the only
  // authorised row; never reuse the other visitor's collection headers.
  assert.deepEqual(comparable(await read(app,visitor)),expected);
  let revokeAtSend=false;
  // preSerialization hooks must be registered before the app is booted; use a
  // separate strict app for the race, still against the same real Store.
  const racing=createApp({store,visitors:store,repositoryAccess:{store,checker:proof}});
  t.after(()=>racing.close());
  racing.addHook('preSerialization',async(_request,_reply,payload)=>{
    if(revokeAtSend){revokeAtSend=false;assert.ok(store.remove(visitor,owner,primary));}
    return payload;
  });
  await verify(racing,visitor);revokeAtSend=true;
  const late=await read(racing,visitor);
  assert.ok(late.statusCode===404||late.statusCode===409||late.statusCode===503,late.body);
  assert.ok(!late.body.includes(head));
  assert.equal(late.headers['cache-control'],'private, no-store');
  assert.ok(store.addBound(visitor,binding));
  await checkEmpty(visitor,1); // old membership nonce cannot authorize replacement
  await verify(app,visitor);
  clock+=60_001;tick+=60_001;
  const calls=anonymous.calls.length;
  await checkEmpty(visitor,1);
  assert.equal(anonymous.calls.length,calls,'expired collection must not renew proof');
});
