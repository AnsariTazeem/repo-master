import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test, type TestContext } from 'node:test';
import { createImportService, createRepositoryProofChecker } from '../src/server/jobs/index.ts';
import { createApp } from '../src/server/app.ts';
import { visitorCookieName,newVisitorId } from '../src/server/visitors/index.ts';
import { openStore } from '../src/server/store/index.ts';
import { createGithubClient, createPublicGithubClient, isLiteralBranch, parseBranch } from '../src/server/repositories/index.ts';
import { mockGithubFetch } from './support/mock-github.ts';

const owner='acme',name='branch-safety',url='https://github.com/'+owner+'/'+name,branch='release/v2',upstreamId=701;
const request={owner,name,defaultBranch:'main',branch,upstreamId};
function fixture(t:TestContext){
  const dir=mkdtempSync(join(tmpdir(),'repo-master-branch-authority-')),path=join(dir,'state.sqlite');
  const store=openStore(path,[],{verifiedRuntime:true}),writer=new DatabaseSync(path);
  t.after(()=>{writer.close();store.close();rmSync(dir,{recursive:true,force:true});});
  const snapshot=()=>['repositories','import_jobs','merges','import_cursors','collection_entries','visitor_saved_repository_addresses','visitors'].map(table=>writer.prepare('SELECT * FROM '+table+' ORDER BY rowid').all());
  return {store,writer,snapshot};
}

test('an exact bound queued/running workspace cannot be retargeted or lose its original saved and job identity',t=>{
  const f=fixture(t),first=f.store.enqueueImport(request,1),binding=f.store.accessIdentity(owner,name)!;
  const member=f.store.addBoundReceipt('visitor',binding,{branch,assertCurrent(){}})!;
  assert.ok(member);
  const before=f.snapshot();
  assert.throws(()=>f.store.enqueueImport({...request,branch:'next'},2),{code:'conflict'});
  assert.deepEqual(f.snapshot(),before);
  const attempt=f.store.claimJob(3,1000)!;
  assert.equal(attempt.branch,branch);
  const running=f.snapshot();
  assert.throws(()=>f.store.enqueueImport({...request,branch:'next'},4),{code:'conflict'});
  assert.deepEqual(f.snapshot(),running);
  const repeated=f.store.enqueueImport({...request,branch,defaultBranch:'new-default'},5);
  assert.equal(repeated.jobId,first.jobId);
  assert.equal(repeated.created,false);
  assert.equal(f.store.importAdmissionHeader(owner,name)?.branch,branch);
  assert.equal(f.store.importAdmissionHeader(owner,name)?.defaultBranch,'main');
  assert.deepEqual(f.store.memberIdentity('visitor',owner,name),member);
  assert.ok(f.store.ownsCurrentJob(attempt,6));
});

test('fresh explicit branch and branchless unfinished reopen share that branch and the original grant',async t=>{
  const f=fixture(t);
  const publicPath='/repos/'+owner+'/'+name;
  const routes:Record<string,unknown>={
    [publicPath]:{id:upstreamId,owner:{login:owner},name,default_branch:'main',private:false,visibility:'public'},
    [publicPath+'/branches/release/v2']:{name:branch},
    [publicPath+'/branches/next']:{name:'next'},
  };
  const remote=mockGithubFetch(routes);
  const legacy=mockGithubFetch({});
  const publicGithub=createPublicGithubClient({fetch:remote.fetch});
  let wall=1_800_000_000_000,tick=0;
  const now=()=>wall,checker=createRepositoryProofChecker({store:f.store,github:publicGithub,now,monotonicNow:()=>tick,ttlMs:60_000});
  let kicks=0;
  const svc=createImportService({store:f.store,github:createGithubClient({token:'',fetch:legacy.fetch}),publicGithub,visibility:checker,now,importer:{kick(){kicks++;}}});
  const fresh=await svc.submit({url,branch},'visitor');
  assert.equal(fresh.branch,branch);assert.equal(fresh.defaultBranch,'main');
  assert.ok(fresh.verifiedAccess?.confirmBranch());
  const original=fresh.verifiedAccess!;
  const binding=f.store.accessIdentity(owner,name)!;
  const pending=f.store.claimJob(wall,1_000)!;
  assert.equal(pending.branch,branch);
  assert.ok(f.store.writeImport(pending,()=>f.store.saveMerge(binding.repositoryId,{number:7,url:url+'/pull/7',before:'',landed:'',status:'queued'}),now));
  wall+=1;
  const reopen=await svc.submit({url},'visitor');
  assert.equal(reopen.branch,branch);assert.equal(reopen.defaultBranch,'main');
  assert.equal(reopen.verifiedAccess?.grant,original.grant);
  assert.equal(reopen.verifiedAccess?.membershipEpoch,original.membershipEpoch);
  const before=f.snapshot(),calls=remote.calls.length,oldKicks=kicks;
  await assert.rejects(svc.submit({url,branch:'next'},'other'),{code:'conflict'});
  assert.deepEqual(f.snapshot(),before);assert.equal(kicks,oldKicks);
  assert.equal(remote.calls.length,calls,'no branch lookup is needed to refuse the existing mismatch');
  assert.equal(legacy.calls.length,0);
  assert.ok(f.store.ownsCurrentJob(pending,wall));

  // Once the original proof expires, a mismatched branch request still has
  // to validate public identity before choosing any branch-specific result.
  wall+=60_001;tick+=60_001;
  routes[publicPath]={status:503};
  const proofCalls=remote.calls.length;
  await assert.rejects(svc.submit({url,branch:'next'},'other'),{code:'unavailable'});
  assert.ok(remote.calls.length>proofCalls);
  assert.deepEqual(f.snapshot(),before,'proof quota may change, but not the branch, jobs or membership');
  assert.equal(kicks,oldKicks);
});

test('contradictory pending job, expired admission and stale saved branch are not silently reclassified',t=>{
  const f=fixture(t),first=f.store.enqueueImport(request,1),binding=f.store.accessIdentity(owner,name)!;
  assert.ok(f.store.addBoundReceipt('visitor',binding,{branch,assertCurrent(){}}));
  f.writer.prepare("UPDATE import_jobs SET branch='other' WHERE id=?").run(first.jobId);
  const conflicted=f.snapshot();
  assert.throws(()=>f.store.enqueueImport(request,2),{code:'conflict'});
  assert.deepEqual(f.snapshot(),conflicted);
  f.writer.prepare('UPDATE import_jobs SET branch=? WHERE id=?').run(branch,first.jobId);
  const stable=f.snapshot();let checks=0;
  assert.throws(()=>f.store.enqueueImport({...request,assertAdmission(){if(++checks===2)throw Error('original proof expired');}},3),/original proof expired/);
  assert.deepEqual(f.snapshot(),stable);
  let memberChecks=0;
  assert.throws(()=>f.store.addBoundReceipt('other',binding,{branch,assertCurrent(){if(++memberChecks===2)throw Error('original proof expired');}}),/original proof expired/);
  assert.deepEqual(f.snapshot(),stable);
  f.writer.prepare("UPDATE visitor_saved_repository_addresses SET branch='other' WHERE visitor_id='visitor'").run();
  const stale=f.snapshot();
  assert.throws(()=>f.store.addBoundReceipt('visitor',binding,{branch,assertCurrent(){}}),{code:'conflict'});
  assert.deepEqual(f.snapshot(),stale);
  assert.ok(f.store.importBranchMatches(binding,branch));
  assert.equal(f.store.importBranchMatches(binding,'other'),false);
});

test('authoritative ref names preserve literal Git names including Unicode, plus, and @ without an added length cap',async t=>{
  for(const valid of ['main','release+β/@stable','@','build/x+y','a'.repeat(240)+'/'+'b'.repeat(240),'emoji-🧪'])assert.ok(isLiteralBranch(valid),valid);
  for(const invalid of [undefined,null,1,{},'','/a','a/','a//b','.hidden/x','x/.bad','x.lock/y','x/y.lock','dot..dot','end.','x@{1}','x y','a~1','a^1','a:b','a?b','a*b','a[b','a\\b','a\x7fb','a\x00b','\ud800','\udc00'])assert.equal(isLiteralBranch(invalid),false,String(invalid));
  assert.throws(()=>parseBranch('release+β/@stable'),{code:'invalid'},'existing explicit input contract is unchanged');
  const f=fixture(t),observed='release+β/@stable';
  const publicGithub=createPublicGithubClient({fetch:mockGithubFetch({['/repos/'+owner+'/'+name]:{id:upstreamId,owner:{login:owner},name,default_branch:observed,private:false,visibility:'public'}}).fetch});
  const now=()=>1_800_000_000_000,checker=createRepositoryProofChecker({store:f.store,github:publicGithub,now,monotonicNow:()=>0,ttlMs:60_000});
  const service=createImportService({store:f.store,github:publicGithub,publicGithub,visibility:checker,now,importer:{kick(){}}});
  const first=await service.submit({url},'visitor'),second=await service.submit({url},'visitor');
  assert.equal(first.branch,observed);assert.equal(second.branch,observed);assert.equal(second.verifiedAccess?.grant,first.verifiedAccess?.grant);
  assert.equal(f.store.claimJob(now(),1000)?.branch,observed);
});

function strictFixture(t:TestContext){
  const f=fixture(t),visitor=newVisitorId(),publicPath='/repos/'+owner+'/'+name;
  const routes:Record<string,unknown>={
    [publicPath]:{id:upstreamId,owner:{login:owner},name,default_branch:'main',private:false,visibility:'public'},
    [publicPath+'/branches/release/v2']:{name:branch},
    [publicPath+'/pulls/9']:{html_url:url+'/pull/9',merged_at:'2026-01-01T00:01:00Z',commits:1,merge_commit_sha:'c'.repeat(40),base:{sha:'b'.repeat(40),ref:branch},head:{sha:'c'.repeat(40)}},
  };
  const remote=mockGithubFetch(routes),publicGithub=createPublicGithubClient({fetch:remote.fetch});
  const now=()=>1_800_000_000_000,checker=createRepositoryProofChecker({store:f.store,github:publicGithub,now,monotonicNow:()=>0,ttlMs:60_000});
  let kicks=0;
  const service=createImportService({store:f.store,github:publicGithub,publicGithub,visibility:checker,now,importer:{kick(){kicks++;}}});
  const app=createApp({store:f.store,visitors:f.store,repositoryAccess:{store:f.store,checker},imports:service});
  t.after(()=>app.close());
  const headers={cookie:visitorCookieName+'='+visitor};
  const collection='/api/repositories',older=collection+'/'+owner+'/'+name+'/merges/older';
  const post=(target:string,payload:object)=>app.inject({method:'POST',url:target,headers,payload});
  const seeded=async()=>{
    const reply=await post(collection,{url,branch});assert.equal(reply.statusCode,202,reply.body);
    const binding=f.store.accessIdentity(owner,name)!;
    const job=f.store.claimJob(now(),1000)!;assert.ok(f.store.completeJob(job,now));f.store.setRepositoryStatus(binding.repositoryId,'ready');
    f.store.saveImportCursor(binding.repositoryId,branch,{oldest:{mergedAt:'2026-01-01T00:00:00Z',number:1},exhausted:false});
    return binding;
  };
  const workRows=()=>['import_jobs','merges','import_cursors'].map(table=>f.writer.prepare('SELECT * FROM '+table+' ORDER BY rowid').all());
  return {...f,app,headers,visitor,service,checker,post,collection,older,kicks:()=>kicks,seeded,workRows};
}

test('strict older request cannot queue after the original visitor membership is revoked at the enqueue write lock',async t=>{
  const f=strictFixture(t);await f.seeded();const before=f.workRows(),kicks=f.kicks();
  const original=DatabaseSync.prototype.exec;let armed=true;
  t.mock.method(DatabaseSync.prototype,'exec',function(this:DatabaseSync,sql:string){
    if(armed&&this!==f.writer&&sql==='BEGIN IMMEDIATE'){
      armed=false;
      // Real independent connection removes only the original member before
      // the enqueue write lock. The public artifact/proof is still live.
      f.writer.prepare('DELETE FROM collection_entries WHERE visitor_id=?').run(f.visitor);
    }
    return Reflect.apply(original,this,[sql]);
  });
  const reply=await f.post(f.older,{});
  assert.equal(armed,false,'must hit the actual enqueue writer boundary');
  assert.ok([404,409,503].includes(reply.statusCode),reply.body);
  assert.deepEqual(f.workRows(),before);assert.equal(f.kicks(),kicks);
});

test('strict older response rejects a replaced final branch header without kicking another job',async t=>{
  const f=strictFixture(t);const binding=await f.seeded(),kicks=f.kicks(),head=f.store.importAdmissionHeader(owner,name)!;
  let reads=0;
  const original=f.store.importAdmissionHeader;
  t.mock.method(f.store,'importAdmissionHeader',(...args:Parameters<typeof original>)=>{
    const header=original(...args);
    if(++reads===2&&header){
      const wrong={...header,branch:'other'};
      Object.defineProperty(wrong,'artifactKey',{value:binding.artifactKey});
      return wrong;
    }
    return header;
  });
  const reply=await f.post(f.older,{});
  assert.equal(reply.statusCode,409,reply.body);assert.ok(reads>=2);assert.equal(f.kicks(),kicks);
  assert.equal(f.store.importAdmissionHeader(owner,name)?.branch,head.branch);
  // A job already admitted under an exact current scope is retained; only
  // its response/kick is refused after later contradictory evidence.
  assert.ok(f.store.claimJob(1_800_000_000_000,1000)?.branch===branch);
});

test('stale saved literal branch cannot queue failed, unfinished or targeted work before membership checking',async t=>{
  const f=strictFixture(t),binding=await f.seeded();
  f.writer.prepare("UPDATE visitor_saved_repository_addresses SET branch='other' WHERE visitor_id=?").run(f.visitor);
  for(const mode of ['failed','unfinished','targeted'] as const){
    f.store.setRepositoryStatus(binding.repositoryId,mode==='failed'?'failed':'ready');
    if(mode==='unfinished')f.store.saveMerge(binding.repositoryId,{number:8,url:url+'/pull/8',before:'',landed:'',status:'queued'});
    const before=f.snapshot(),kicks=f.kicks();
    const reply=await f.post(f.collection,mode==='targeted'?{url,pullNumber:9}:{url});
    assert.equal(reply.statusCode,409,reply.body);assert.deepEqual(f.snapshot(),before);assert.equal(f.kicks(),kicks);
  }
});

test('exact saved member receipt is checked within the actual enqueue transaction before any metadata or work mutation',t=>{
  const f=fixture(t),id=f.store.enqueueImport(request,1).repositoryId,binding=f.store.accessIdentity(owner,name)!;
  const member=f.store.addBoundReceipt('visitor',binding,{branch,assertCurrent(){}})!;
  const original=DatabaseSync.prototype.exec;let armed=true,atLock:ReturnType<typeof f.snapshot>|undefined;
  t.mock.method(DatabaseSync.prototype,'exec',function(this:DatabaseSync,sql:string){
    if(armed&&this!==f.writer&&sql==='BEGIN IMMEDIATE'){
      armed=false;f.writer.prepare("UPDATE visitor_saved_repository_addresses SET branch='other' WHERE visitor_id='visitor'").run();atLock=f.snapshot();
    }
    return Reflect.apply(original,this,[sql]);
  });
  assert.throws(()=>f.store.enqueueImport({...request,expectedRepositoryId:id,expectedArtifactKey:binding.artifactKey,
    visitorId:'visitor',admissionMember:{visitorId:'visitor',membershipEpoch:member.membershipEpoch}},2),{code:'conflict'});
  assert.equal(armed,false);assert.ok(atLock);assert.deepEqual(f.snapshot(),atLock);
});

test('strict older response cannot adopt a genuinely replaced artifact after committing its original branch job',async t=>{
  const f=strictFixture(t),binding=await f.seeded(),kicks=f.kicks();
  let reads=0;
  const original=f.store.importAdmissionHeader;
  t.mock.method(f.store,'importAdmissionHeader',(...args:Parameters<typeof original>)=>{
    if(++reads===2){
      // The old job may have committed validly while the original scope
      // lived; the new artifact must never be returned as its response.
      assert.ok(f.store.retireIdentity(binding.repositoryId,binding.artifactKey));
      f.store.enqueueImport(request,1_800_000_000_000);
    }
    return original(...args);
  });
  const reply=await f.post(f.older,{});
  assert.equal(reply.statusCode,409,reply.body);
  assert.ok(reads>=2);assert.equal(f.kicks(),kicks);
  const active=f.store.accessIdentity(owner,name)!;
  assert.notEqual(active.artifactKey,binding.artifactKey);
  assert.equal(f.store.memberIdentity(f.visitor,owner,name),undefined);
});

test('the exact captured member epoch is required inside the enqueue write lock even when its literal branch is unchanged',t=>{
  const f=fixture(t),id=f.store.enqueueImport(request,1).repositoryId,binding=f.store.accessIdentity(owner,name)!;
  const member=f.store.addBoundReceipt('visitor',binding,{branch,assertCurrent(){}})!;
  const original=DatabaseSync.prototype.exec;let armed=true,atLock:ReturnType<typeof f.snapshot>|undefined;
  t.mock.method(DatabaseSync.prototype,'exec',function(this:DatabaseSync,sql:string){
    if(armed&&this!==f.writer&&sql==='BEGIN IMMEDIATE'){
      armed=false;f.writer.prepare("UPDATE visitor_saved_repository_addresses SET epoch=epoch+100 WHERE visitor_id='visitor'").run();atLock=f.snapshot();
    }
    return Reflect.apply(original,this,[sql]);
  });
  assert.throws(()=>f.store.enqueueImport({...request,expectedRepositoryId:id,expectedArtifactKey:binding.artifactKey,
    visitorId:'visitor',admissionMember:{visitorId:'visitor',membershipEpoch:member.membershipEpoch}},2),{code:'conflict'});
  assert.equal(armed,false);assert.ok(atLock);assert.deepEqual(f.snapshot(),atLock);
});

for(const race of ['before-install','after-install','summary-mismatch'] as const)test('strict import refuses final branch evidence: '+race,async t=>{
  const f=strictFixture(t),original=f.service.submit;let checks=0;
  t.mock.method(f.service,'submit',async(...args:Parameters<typeof original>)=>{
    const summary=await original(...args),evidence=summary.verifiedAccess;
    assert.ok(evidence&&evidence.confirmBranch(),'actual validated import evidence required');
    // Deliberately race the real callback, rather than having a fake always
    // true grant. The original captured artifact/branch closure still runs.
    return {...summary,...(race==='summary-mismatch'?{branch:'different-response'}:{}),verifiedAccess:{
      ...evidence,confirmBranch(){
        checks++;
        if((race==='before-install'&&checks===1)||(race==='after-install'&&checks===2)){
          f.writer.prepare("UPDATE repositories SET branch='other' WHERE id=? AND artifact_key=?").run(evidence.binding.repositoryId,evidence.binding.artifactKey);
        }
        return evidence.confirmBranch();
      },
    }};
  });
  const reply=await f.post(f.collection,{url,branch});
  assert.equal(reply.statusCode,202,reply.body);
  const accepted=reply.json().repository;
  assert.equal(accepted.accessState,'needs-verification');
  assert.equal(accepted.branch,'');assert.equal(accepted.defaultBranch,'');
  assert.equal(accepted.accessScope,undefined);assert.equal(accepted.verifiedAccess,undefined);
  assert.equal(checks,race==='before-install'?1:race==='after-install'?2:0);
  const list=await f.app.inject({method:'GET',url:f.collection,headers:f.headers});
  assert.equal(list.statusCode,200,list.body);assert.deepEqual(list.json().repositories,[]);
});


test('exact captured branch reader rejects wrong identity, invalid stored branch and retired generation',t=>{
  const f=fixture(t),id=f.store.enqueueImport(request,1).repositoryId,binding=f.store.accessIdentity(owner,name)!;
  assert.equal(f.store.importBranchForBinding(binding),branch);
  for(const other of [
    {...binding,repositoryId:id+1},
    {...binding,upstreamId:upstreamId+1},
    {...binding,owner:owner.toUpperCase()},
    {...binding,name:name+'-other'},
    {...binding,artifactKey:'00000000-0000-4000-8000-000000000001'},
    {...binding,repositoryId:Number.MAX_SAFE_INTEGER+1},
  ])assert.equal(f.store.importBranchForBinding(other),undefined);
  f.writer.prepare("UPDATE repositories SET branch='bad~ref' WHERE id=?").run(id);
  assert.equal(f.store.importBranchForBinding(binding),undefined);
  f.writer.prepare('UPDATE repositories SET branch=? WHERE id=?').run(branch,id);
  assert.ok(f.store.retireIdentity(id,binding.artifactKey));
  const next=f.store.enqueueImport(request,2);
  const active=f.store.accessIdentity(owner,name)!;
  assert.notEqual(next.repositoryId,id);assert.notEqual(active.artifactKey,binding.artifactKey);
  assert.equal(f.store.importBranchForBinding(binding),undefined);
  assert.equal(f.store.importBranchForBinding(active),branch);
});

test('branchless existing admission does not borrow a new tracked branch while original public verification awaits',{timeout:10_000},async t=>{
  const f=fixture(t),id=f.store.enqueueImport(request,1).repositoryId,binding=f.store.accessIdentity(owner,name)!;
  assert.ok(f.store.addBoundReceipt('visitor',binding,{branch,assertCurrent(){}}));
  let entered!:()=>void,release!:()=>void;
  const began=new Promise<void>(r=>{entered=r;});
  const wait=new Promise<void>(r=>{release=r;});
  const now=()=>1_800_000_000_000;
  const checker=createRepositoryProofChecker({store:f.store,now,monotonicNow:()=>0,ttlMs:60_000,github:{
    async repository(){entered();await wait;return {owner,name,upstreamId,defaultBranch:'main'};}
  }});
  const remote=mockGithubFetch({});
  const publicGithub=createPublicGithubClient({fetch:remote.fetch});
  let kicks=0;
  const service=createImportService({store:f.store,github:publicGithub,publicGithub,visibility:checker,now,importer:{kick(){kicks++;}}});
  const pending=service.submit({url},'visitor');
  try{
    await Promise.race([began,pending.then(()=>{throw Error('Admission completed before original proof');})]);
    // Simulate an old writer that retargets both catalogue and pending work
    // without changing the artifact. A later matching read is not authority.
    f.writer.prepare("UPDATE repositories SET branch='other' WHERE id=?").run(id);
    f.writer.prepare("UPDATE import_jobs SET branch='other' WHERE repository_id=? AND kind='import'").run(id);
    assert.equal(f.store.importBranchForBinding(binding),'other');
    const afterRace=f.snapshot();
    release();
    await assert.rejects(pending,{code:'conflict'});
    assert.deepEqual(f.snapshot(),afterRace);assert.equal(kicks,0);assert.equal(remote.calls.length,0);
  }finally{release();await pending.catch(()=>undefined);}
});
