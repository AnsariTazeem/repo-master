import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test, type TestContext } from 'node:test';
import { createEmbedWorker, createImporter, createRepositoryProofChecker, createSummaryWorker, createViewWorker } from '../src/server/jobs/index.ts';
import type { ViewService } from '../src/server/views/index.ts';
import { createGithubClient, createPublicGithubClient } from '../src/server/repositories/index.ts';
import { openStore, releaseLockedJob, type ImportJob, type JobLease } from '../src/server/store/index.ts';

const address={owner:'acme',name:'workspace',defaultBranch:'main',branch:'Release/One',upstreamId:701};
const merge={number:7,url:'https://github.com/acme/workspace/pull/7',before:'a'.repeat(40),landed:'b'.repeat(40),status:'ready' as const};

function fixture(t:TestContext,verified=true){
  const root=mkdtempSync(join(tmpdir(),'branch-worker-authority-')),path=join(root,'fixture.sqlite');
  const store=openStore(path,[],{verifiedRuntime:verified}),raw=new DatabaseSync(path);
  raw.exec('PRAGMA foreign_keys=ON');
  t.after(()=>{raw.close();store.close();rmSync(root,{recursive:true,force:true});});
  const snapshot=()=>['repositories','import_jobs','merges','import_cursors','collection_entries','visitor_saved_repository_addresses','graph_snapshots']
    .map(table=>raw.prepare('SELECT * FROM '+table+' ORDER BY rowid').all());
  return {root,store,raw,snapshot};
}
function rejectsAll(f:ReturnType<typeof fixture>,job:JobLease,now:number){
  const before=f.snapshot();
  assert.equal(f.store.ownsCurrentJob(job,now),false);
  assert.equal(f.store.extendLease(job,now,100),false);
  assert.equal(f.store.completeJob(job,now),false);
  assert.equal(f.store.retryJob(job,'stale',now+1,now),false);
  assert.equal(f.store.failJob(job,'stale',now),false);
  assert.equal(f.store.releaseJob(job,now+1,now),false);
  assert.equal(f.store.setIndexProgress(job,1,4,now),false);
  assert.equal(f.store.publishIndex(job,[],'indexed',now),false);
  if(job.kind==='import'){
    assert.equal(f.store.writeImport(job,()=>assert.fail('stale callback ran'),now),false);
    assert.equal(f.store.publishImportedMerge(job,merge,now),undefined);
    assert.equal(f.store.setDefaultBranch(job,'another-default',now),false);
  }
  assert.deepEqual(f.snapshot(),before);
}

test('both branch rows changing under one token cannot reauthorize an already claimed import',async t=>{
  const f=fixture(t),first=f.store.enqueueImport(address,1),job=f.store.claimJob(2,1000)!;
  assert.ok(job&&job.id===first.jobId);
  assert.equal(job.kind,'import');assert.equal(job.claimedAt,2);assert.equal(job.trackedBranch,address.branch);
  assert.ok(f.store.ownsCurrentJob(job,3));
  const sparse={id:job.id,token:job.token} as unknown as JobLease;
  assert.equal(f.store.extendLease(sparse,3,100),false);
  assert.equal(f.store.releaseJob(sparse,4,3),false);
  for(const branch of ['next','HEAD~1']){
    f.raw.prepare('UPDATE repositories SET branch=? WHERE id=?').run(branch,first.repositoryId);
    f.raw.prepare('UPDATE import_jobs SET branch=? WHERE id=?').run(branch,first.jobId);
    rejectsAll(f,job,3);
    const before=f.snapshot();
    assert.equal(await releaseLockedJob(f.store,job,4,100,()=>3),false);
    assert.throws(()=>f.store.saveImportCursor(first.repositoryId,address.branch,{exhausted:false}),{code:'conflict'});
    assert.deepEqual(f.snapshot(),before);
  }
});

test('exact current kind and target are captured independently of mutable job rows',t=>{
  const f=fixture(t),first=f.store.enqueueImport({...address,target:{...merge,before:'',landed:'',status:'queued'}},1),job=f.store.claimJob(2,1000)!;
  assert.ok(f.store.ownsCurrentJob(job,3));
  // Wrong target with otherwise exact lease must never create another PR.
  const initial=f.snapshot();assert.equal(f.store.publishImportedMerge(job,{...merge,number:8},3),undefined);assert.deepEqual(f.snapshot(),initial);
  f.raw.prepare('UPDATE import_jobs SET merge_number=? WHERE id=?').run(8,first.jobId);
  rejectsAll(f,job,3);
  f.raw.prepare("UPDATE import_jobs SET merge_number=7,kind='index',branch='',artifact_data_epoch=1 WHERE id=?").run(first.jobId);
  rejectsAll(f,job,3);
});

test('derived leases cannot cross branch or kind after an exact original claim',t=>{
  const f=fixture(t),first=f.store.enqueueImport(address,1),job=f.store.claimJob(2,100)!;
  assert.ok(f.store.publishImportedMerge(job,merge,3));
  assert.ok(f.store.completeJob(job,3));
  const index=f.store.claimIndexJob(4,100)!;assert.ok(index);
  assert.equal(index.trackedBranch,address.branch);
  assert.ok(f.store.ownsCurrentJob(index,5));
  assert.ok(f.store.setIndexProgress(index,1,4,5));
  f.raw.prepare("UPDATE repositories SET branch='next' WHERE id=?").run(first.repositoryId);
  rejectsAll(f,index,5);
  f.raw.prepare('UPDATE repositories SET branch=? WHERE id=?').run(address.branch,first.repositoryId);
  // These rows have the same branchless derived layout, unlike an import.
  f.raw.prepare("UPDATE import_jobs SET kind='view' WHERE id=?").run(index.id);
  rejectsAll(f,index,5);
  f.raw.prepare("UPDATE import_jobs SET kind='import',branch=? WHERE id=?").run(address.branch,index.id);
  rejectsAll(f,index,5);
});

test('exact expiry and a clock before the original claim refuse writes until legitimate takeover',t=>{
  const f=fixture(t),first=f.store.enqueueImport(address,1),old=f.store.claimJob(10,10)!;
  assert.ok(old&&f.store.ownsCurrentJob(old,10));
  rejectsAll(f,old,9);rejectsAll(f,old,20);
  const current=f.store.claimJob(20,100)!;assert.ok(current&&current.id===first.jobId&&current.token!==old.token);
  rejectsAll(f,old,21);assert.ok(f.store.ownsCurrentJob(current,21));
  assert.ok(f.store.extendLease(current,()=>21,100));assert.ok(f.store.completeJob(current,()=>22));
  assert.equal(f.store.jobState(first.jobId)?.status,'done');
});

test('invalid literal and expired mismatched legacy jobs are retained but cannot starve a healthy due import',t=>{
  const f=fixture(t),bad=f.store.enqueueImport({...address,maxAttempts:1},1),old=f.store.claimJob(2,10)!;
  const malformed=f.store.enqueueImport({...address,name:'malformed',upstreamId:702},3);
  f.raw.prepare("UPDATE repositories SET branch='HEAD~1' WHERE id=?").run(malformed.repositoryId);
  f.raw.prepare("UPDATE import_jobs SET branch='HEAD~1' WHERE id=?").run(malformed.jobId);
  f.raw.prepare("UPDATE repositories SET branch='next' WHERE id=?").run(bad.repositoryId);
  assert.equal(f.store.claimJob(12,100),undefined);
  assert.equal(f.store.jobState(old.id)?.status,'running');
  const intact=f.snapshot(),neighbor=f.store.enqueueImport({...address,name:'neighbor',branch:'main',upstreamId:703},12);
  const next=f.store.claimJob(12,100);assert.equal(next?.repositoryId,neighbor.repositoryId);
  const state=f.snapshot();
  // Compare the entire unchanged original rows, not just their status string.
  for(let i=0;i<intact.length;i++)assert.deepEqual(state[i].slice(0,intact[i].length),intact[i]);
  rejectsAll(f,old,12);
});

test('only an exact live unbound fixture attempt may resolve an initially unknown default',t=>{
  const f=fixture(t,false),first=f.store.enqueueImport({owner:'acme',name:'legacy',defaultBranch:''},1);
  const old=f.store.claimJob(2,10)!;
  const before=f.snapshot();
  assert.equal(f.store.setDefaultBranch(old,'main',12),false);assert.deepEqual(f.snapshot(),before);
  const live=f.store.claimJob(12,100)!;
  assert.equal(f.store.setDefaultBranch(old,'main',13),false);
  assert.equal(f.store.setDefaultBranch(live,'main',13),true);
  assert.equal(f.store.jobState(first.jobId)?.status,'running');
  assert.equal(f.store.importAdmissionHeader('acme','legacy')?.branch,'main');
  assert.equal(f.store.completeJob({...live,branch:'main'},14),true);
});

test('retarget during a real paused public proof cannot start Git or mutate the old import', {timeout:10_000}, async t=>{
  const f=fixture(t),first=f.store.enqueueImport(address,1);
  let entered!:()=>void,resume!:()=>void;
  const begin=new Promise<void>(done=>{entered=done;}),gate=new Promise<void>(done=>{resume=done;});
  let providerCalls=0,remoteCalls=0,old:ImportJob|undefined;
  const actualClaim=f.store.claimJob;
  t.mock.method(f.store,'claimJob',(...args:Parameters<typeof actualClaim>)=>{old=actualClaim(...args);return old;});
  const now=()=>10;
  const publicGithub=createPublicGithubClient({fetch:async input=>{
    assert.equal(String(input),'https://api.github.com/repos/acme/workspace');providerCalls++;entered();await gate;
    return Response.json({id:address.upstreamId,owner:{login:address.owner},name:address.name,
      full_name:'acme/workspace',default_branch:'main',private:false,visibility:'public'});
  }});
  const proof=createRepositoryProofChecker({store:f.store,github:publicGithub,now,monotonicNow:now});
  const importer=createImporter({store:f.store,proof,publicGithub,github:createGithubClient({token:'',fetch:async()=>{throw Error('unexpected legacy provider');}}),
    gitRoot:f.root,now,leaseMs:100,remoteUrl:()=>{remoteCalls++;throw Error('stale attempt started Git');}});
  const pending=importer.runOnce().then(value=>({value}),error=>({error}));
  let snapshot:ReturnType<typeof f.snapshot>|undefined;
  try{
    await Promise.race([begin,pending.then(()=>{throw Error('proof did not suspend');})]);
    assert.ok(old&&f.store.ownsCurrentJob(old,10));
    f.raw.prepare("UPDATE repositories SET branch='next' WHERE id=?").run(first.repositoryId);
    f.raw.prepare("UPDATE import_jobs SET branch='next' WHERE id=?").run(first.jobId);
    snapshot=f.snapshot();
  }finally{resume();}
  assert.deepEqual(await pending,{value:true});
  assert.equal(providerCalls,1);assert.equal(remoteCalls,0);
  assert.ok(readdirSync(f.root).every(name=>name.startsWith('fixture.sqlite')));
  assert.deepEqual(f.snapshot(),snapshot);
});


test('the write-lock reacquires the original clock and branch authority before renewal',t=>{
  const f=fixture(t),first=f.store.enqueueImport(address,1),job=f.store.claimJob(2,100)!;
  let clock=3,armed=true;
  const original=DatabaseSync.prototype.exec;
  t.mock.method(DatabaseSync.prototype,'exec',function(this:DatabaseSync,sql:string){
    if(armed&&this!==f.raw&&sql==='BEGIN IMMEDIATE'){
      armed=false;clock=102;
      f.raw.prepare("UPDATE repositories SET branch='changed-at-lock' WHERE id=?").run(first.repositoryId);
      f.raw.prepare("UPDATE import_jobs SET branch='changed-at-lock' WHERE id=?").run(first.jobId);
    }
    return original.call(this,sql);
  });
  assert.equal(f.store.extendLease(job,()=>clock,100),false);
  assert.equal(armed,false);
  assert.equal(f.raw.prepare('SELECT lease_expires_at FROM import_jobs WHERE id=?').get(first.jobId)?.lease_expires_at,102);
  rejectsAll(f,job,clock);
});

test('malformed physical UTF-8 and missing tracked branches do not acquire a bound lease',t=>{
  const f=fixture(t),bad=f.store.enqueueImport(address,1),missing=f.store.enqueueImport({...address,name:'unknown',upstreamId:702},2);
  f.raw.prepare("UPDATE repositories SET branch=CAST(X'ff' AS TEXT) WHERE id=?").run(bad.repositoryId);
  f.raw.prepare("UPDATE import_jobs SET branch=CAST(X'ff' AS TEXT) WHERE id=?").run(bad.jobId);
  f.raw.prepare("UPDATE repositories SET branch=NULL WHERE id=?").run(missing.repositoryId);
  assert.equal(f.store.claimJob(3,100),undefined);
  assert.equal(f.store.jobState(bad.jobId)?.status,'queued');assert.equal(f.store.jobState(missing.jobId)?.status,'queued');
  assert.equal(f.raw.prepare('SELECT hex(CAST(branch AS BLOB)) bytes FROM repositories WHERE id=?').get(bad.repositoryId)?.bytes,'FF');
  assert.equal(f.raw.prepare('SELECT branch FROM repositories WHERE id=?').get(missing.repositoryId)?.branch,null);
});


function preparedDerived(t:TestContext){
  const f=fixture(t);
  f.store.enqueueImport(address,1);
  assert.ok(f.store.addBoundReceipt('visitor',f.store.accessIdentity(address.owner,address.name)!));
  const imported=f.store.claimJob(2,100)!;
  assert.ok(f.store.publishImportedMerge(imported,merge,3));
  assert.ok(f.store.completeJob(imported,3));
  const index=f.store.claimIndexJob(4,100)!;
  return {...f,index};
}

test('index publication rolls back original graph disposition and dependent queue work if the exact final lease expires',t=>{
  const f=preparedDerived(t),before=f.snapshot();
  let readings=0;
  assert.throws(()=>f.store.publishIndex(f.index,[],'indexed',()=>++readings===1?5:104),{code:'conflict'});
  assert.ok(readings>=2);
  assert.deepEqual(f.snapshot(),before);
  assert.equal(f.store.jobState(f.index.id)?.status,'running');
});

test('invalid queued work is not runnable backlog, but a previously claimed physical lease stays counted until expiry',t=>{
  const f=preparedDerived(t);
  f.store.saveMerge(f.index.repositoryId,{...merge,number:8,url:'https://github.com/acme/workspace/pull/8'});
  f.store.enqueueIndex(f.index.repositoryId,8,5);
  assert.deepEqual(f.store.queueCounts(5).index,{queued:1,due:1,running:1,oldestWaitMs:0});
  f.raw.prepare("UPDATE repositories SET branch='HEAD~1' WHERE id=?").run(f.index.repositoryId);
  const before=f.snapshot();
  assert.deepEqual(f.store.queueCounts(5).index,{queued:0,due:0,running:1,oldestWaitMs:0});
  assert.deepEqual(f.store.queueCounts(104).index,{queued:0,due:0,running:0,oldestWaitMs:0});
  assert.equal(f.store.claimIndexJob(104,100),undefined);
  assert.deepEqual(f.snapshot(),before);
});

for(const kind of ['embed','summary','view'] as const){
  test(kind+' worker cannot report successful disposition when its lease expires at the completion write lock',async t=>{
    const f=preparedDerived(t);assert.ok(f.store.publishIndex(f.index,[],'indexed',5));
    if(kind==='embed')assert.equal(f.store.requestEmbedding(address.owner,address.name,6),1);
    if(kind==='summary'){
      const view=f.store.claimViewJob(6,100)!;assert.ok(view&&f.store.completeJob(view,7));
    }
    let clock=10,armed=false,lockObserved=false,workCalls=0;
    const now=()=>clock,logs:Record<string,unknown>[]=[];
    const original=DatabaseSync.prototype.exec;
    t.mock.method(DatabaseSync.prototype,'exec',function(this:DatabaseSync,sql:string){
      if(armed&&this!==f.raw&&sql==='BEGIN IMMEDIATE'){
        armed=false;lockObserved=true;clock=20;
      }
      return original.call(this,sql);
    });
    // No provider or Git is used: the controlled worker work callback arms
    // the real SQLite lock race, not a mocked terminal result.
    const options={store:f.store,now,leaseMs:10,log:(line:Record<string,unknown>)=>logs.push(line)};
    const work=()=>{workCalls++;armed=true;};
    const views:ViewService={
      warm:async()=>{work();return true;},
      view:async()=>assert.fail('unexpected view read'),
      generate:async()=>assert.fail('unexpected summary generation'),
      stats:()=>assert.fail('unexpected view stats'),
    };
    const worker=kind==='embed'?createEmbedWorker({...options,gitRoot:f.root,dailyTokens:50000,embed:async()=>{work();return {status:'done',done:1,total:1};}}):
      kind==='summary'?createSummaryWorker({...options,exhausted:()=>false,perRepositoryDaily:10,write:async()=>{work();return 'written';}}):
      createViewWorker({...options,source:f.store,views});
    assert.equal(await worker.runOnce(),true);
    assert.equal(workCalls,1);assert.equal(lockObserved,true);
    const claimed=f.raw.prepare("SELECT status,lease_expires_at,attempt_token FROM import_jobs WHERE kind=? ORDER BY id DESC LIMIT 1").get(kind);
    assert.equal(claimed?.status,'running');assert.equal(claimed?.lease_expires_at,20);assert.ok(claimed?.attempt_token);
    assert.deepEqual(logs,[]);
  });
}


function indexViewArtifact(f:ReturnType<typeof fixture>, request:typeof address, at:number){
  const enrollment=f.store.enqueueImport(request,at);
  assert.ok(f.store.addBoundReceipt('view-visitor',f.store.accessIdentity(request.owner,request.name)!));
  const imported=f.store.claimJob(at+1,100)!;
  assert.equal(imported.repositoryId,enrollment.repositoryId);
  assert.ok(f.store.publishImportedMerge(imported,{...merge,url:`https://github.com/${request.owner}/${request.name}/pull/7`},at+2));
  assert.ok(f.store.completeJob(imported,at+2));
  const index=f.store.claimIndexJob(at+3,100)!;
  assert.equal(index.repositoryId,enrollment.repositoryId);
  assert.ok(f.store.publishIndex(index,[],'indexed',at+4));
  return enrollment.repositoryId;
}

test('a retained invalid live view occupies the global slot until its original deadline but cannot starve healthy views after expiry',t=>{
  const f=fixture(t);
  const oldId=indexViewArtifact(f,address,1);
  const old=f.store.claimViewJob(6,10)!;
  assert.equal(old.repositoryId,oldId);
  const healthyId=indexViewArtifact(f,{...address,name:'healthy-view',upstreamId:702},7);
  assert.notEqual(healthyId,oldId);
  f.raw.prepare("UPDATE repositories SET branch='HEAD~1' WHERE id=?").run(oldId);
  assert.equal(f.store.ownsCurrentJob(old,15),false);
  const before=f.snapshot();
  const retained=()=>f.raw.prepare('SELECT * FROM import_jobs WHERE repository_id=? ORDER BY id').all(oldId);
  const oldRows=retained();
  assert.equal(f.store.claimViewJob(15,100),undefined);
  assert.deepEqual(f.snapshot(),before);
  const current=f.store.claimViewJob(16,100);
  assert.equal(current?.repositoryId,healthyId);
  assert.equal(f.store.jobState(current!.id)?.status,'running');
  assert.deepEqual(retained(),oldRows);
});

test('a retained live invalid-epoch view delays a healthy summary only until the old physical lease expires',t=>{
  const f=fixture(t);
  const healthyId=indexViewArtifact(f,{...address,name:'healthy-summary',upstreamId:702},1);
  const done=f.store.claimViewJob(6,100)!;
  assert.equal(done.repositoryId,healthyId);
  assert.ok(f.store.completeJob(done,7));
  const oldId=indexViewArtifact(f,address,8);
  const old=f.store.claimViewJob(13,10)!;
  assert.equal(old.repositoryId,oldId);
  assert.notEqual(oldId,healthyId);
  f.raw.prepare("UPDATE repositories SET branch='HEAD~1' WHERE id=?").run(oldId);
  f.raw.prepare("UPDATE import_jobs SET artifact_data_epoch=0 WHERE id=?").run(old.id);
  assert.equal(f.store.ownsCurrentJob(old,22),false);
  const before=f.snapshot();
  const retained=()=>f.raw.prepare('SELECT * FROM import_jobs WHERE repository_id=? ORDER BY id').all(oldId);
  const oldRows=retained();
  assert.equal(f.store.claimSummaryJob(22,100,10),undefined);
  assert.deepEqual(f.snapshot(),before);
  const current=f.store.claimSummaryJob(23,100,10);
  assert.equal(current?.repositoryId,healthyId);
  assert.equal(f.store.jobState(current!.id)?.status,'running');
  assert.deepEqual(retained(),oldRows);
});
