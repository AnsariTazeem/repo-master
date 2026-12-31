import assert from 'node:assert/strict';
import { AsyncLocalStorage } from 'node:async_hooks';
import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test, type TestContext } from 'node:test';
import { currentRepositoryFence } from '../src/server/access/index.ts';
import { createImporter, createRepositoryProofChecker } from '../src/server/jobs/index.ts';
import { startJobHeartbeat, withJobRepositoryFence } from '../src/server/jobs/job-fence.ts';
import { createGithubClient, createPublicGithubClient } from '../src/server/repositories/index.ts';
import { isStoreBusy, openStore, type JobLease } from '../src/server/store/index.ts';

const address={owner:'acme',name:'workspace',defaultBranch:'main',branch:'release/one',upstreamId:701};
const merge={number:7,url:'https://github.com/acme/workspace/pull/7',before:'a'.repeat(40),landed:'b'.repeat(40),status:'ready' as const};

function fixture(t:TestContext){
  const root=mkdtempSync(join(tmpdir(),'branch-heartbeat-authority-')),path=join(root,'fixture.sqlite');
  const store=openStore(path,[],{verifiedRuntime:true});
  const peer=openStore(path,[],{verifiedRuntime:true});
  const writer=new DatabaseSync(path);
  t.after(()=>{if(writer.isTransaction)writer.exec('ROLLBACK');writer.close();peer.close();store.close();rmSync(root,{recursive:true,force:true});});
  const row=(job:JobLease)=>({...writer.prepare('SELECT * FROM import_jobs WHERE id=?').get(job.id)!});
  return {root,store,peer,writer,row};
}

function claim(f:ReturnType<typeof fixture>,kind:'import'|'index',leaseMs:number){
  const enrolled=f.store.enqueueImport(address,1);
  if(kind==='import'){
    const job=f.store.claimJob(10,leaseMs);assert.ok(job&&job.id===enrolled.jobId);return job;
  }
  assert.ok(f.store.addBoundReceipt('visitor',f.store.accessIdentity(address.owner,address.name)!));
  const imported=f.store.claimJob(2,100)!;
  assert.ok(imported&&f.store.publishImportedMerge(imported,merge,3)&&f.store.completeJob(imported,3));
  const job=f.store.claimIndexJob(10,leaseMs);assert.ok(job&&job.repositoryId===enrolled.repositoryId);return job;
}

function instrument(f:ReturnType<typeof fixture>,t:TestContext){
  const actual=f.store.extendLease;
  const counts={entered:0,busy:0,renewed:0,rejected:0};
  // This forwards to the real Store operation. The BUSY exception is
  // produced by SQLite's independent writer connection, not a fake result.
  t.mock.method(f.store,'extendLease',(...args:Parameters<typeof actual>)=>{
    counts.entered++;
    try{const accepted=actual(...args);if(accepted)counts.renewed++;else counts.rejected++;return accepted;}
    catch(error){if(isStoreBusy(error))counts.busy++;throw error;}
  });
  return counts;
}

// Node's real setInterval captures async context at registration. Node22's
// MockTimers invokes callbacks directly inside tick(), so reproduce only that
// missing scheduling behavior in the test, not in production or in Store.
function enableBoundIntervals(t:TestContext){
  t.mock.timers.enable({apis:['setInterval']});
  const scheduled=globalThis.setInterval;
  const descriptor=Object.getOwnPropertyDescriptor(globalThis,'setInterval')!;
  const registrations:Array<{scope:ReturnType<typeof currentRepositoryFence>;ticks:number}>=[];
  const wrapper=(callback:()=>void,delay?:number,...args:unknown[])=>{
    assert.equal(args.length,0);
    assert.equal(typeof callback,'function');
    const scope=currentRepositoryFence();
    const entry={scope,ticks:0};
    registrations.push(entry);
    const bound=AsyncLocalStorage.bind(()=>{
      assert.equal(currentRepositoryFence(),scope,'tick must run under the exact registration context');
      entry.ticks++;
      callback();
    });
    return scheduled(bound,delay);
  };
  Object.defineProperty(globalThis,'setInterval',{...descriptor,value:wrapper});
  t.after(()=>{
    assert.equal(globalThis.setInterval,wrapper);
    Object.defineProperty(globalThis,'setInterval',descriptor);
    t.mock.timers.reset();
  });
  return {
    assertOriginal(job:JobLease){
      assert.equal(currentRepositoryFence(),undefined,'test caller must not have borrowed the worker grant');
      assert.equal(registrations.length,1);
      const entry=registrations[0];assert.ok(entry.scope);
      assert.equal(entry.scope.repository,job.owner+'/'+job.name);
      assert.equal(entry.scope.dataKey,'artifact:'+job.artifactKey);
      return entry;
    },
    assertUnscoped(){
      assert.equal(currentRepositoryFence(),undefined);
      assert.equal(registrations.length,1);assert.equal(registrations[0].scope,undefined);
      return registrations[0];
    },
  };
}

function observeProof(t:TestContext,proof:ReturnType<typeof createRepositoryProofChecker>){
  const actual=proof.isCurrent;
  let original:Parameters<typeof actual>[0]|undefined,scopedChecks=0;
  t.mock.method(proof,'isCurrent',(grant:Parameters<typeof actual>[0])=>{
    original??=grant;assert.equal(grant,original,'must check the exact original grant');
    if(currentRepositoryFence())scopedChecks++;
    return actual(grant);
  });
  return ()=>scopedChecks;
}

function beginProof(f:ReturnType<typeof fixture>,t:TestContext,now:()=>number,ttlMs=60_000){
  let calls=0;
  const proof=createRepositoryProofChecker({store:f.store,now,monotonicNow:now,ttlMs,timeoutMs:Math.min(ttlMs,1000),github:{
    async repository(owner,name){calls++;assert.equal(owner,address.owner);assert.equal(name,address.name);return address;},
  }});
  return {proof,calls:()=>calls,scopedChecks:observeProof(t,proof)};
}

function busyTick(f:ReturnType<typeof fixture>,t:TestContext,intervalMs:number){
  f.writer.exec('BEGIN IMMEDIATE');
  try{t.mock.timers.tick(intervalMs);}
  finally{f.writer.exec('ROLLBACK');}
}

for(const kind of ['import','index'] as const){
  test(kind+' heartbeat survives a real competing writer and renews only the original live lease',async t=>{
    const f=fixture(t),job=claim(f,kind,30),counts=instrument(f,t);
    let clock=10;const now=()=>clock;
    const {proof,calls,scopedChecks}=beginProof(f,t,now);
    const timers=enableBoundIntervals(t);
    const errors:unknown[]=[];
    const stop=await withJobRepositoryFence(f.store,proof,job,now,async()=>
      startJobHeartbeat(f.store,job,now,30,{onUnexpectedError:error=>errors.push(error)}));
    t.after(stop);
    const registration=timers.assertOriginal(job),checks=scopedChecks();
    const before=f.row(job);
    clock=20;busyTick(f,t,10);
    assert.equal(registration.ticks,1);assert.ok(scopedChecks()>checks);
    assert.deepEqual(counts,{entered:1,busy:1,renewed:0,rejected:0});assert.deepEqual(f.row(job),before);
    const afterBusyChecks=scopedChecks();
    clock=30;t.mock.timers.tick(10);
    assert.equal(registration.ticks,2);assert.ok(scopedChecks()>afterBusyChecks);
    assert.deepEqual(counts,{entered:2,busy:1,renewed:1,rejected:0});
    assert.deepEqual(f.row(job),{...before,lease_expires_at:60});
    assert.equal(kind==='import'?f.peer.claimJob(40,30):f.peer.claimIndexJob(40,30),undefined);
    assert.ok(f.peer.ownsCurrentJob(job,40));
    stop();clock=40;t.mock.timers.tick(10);
    assert.equal(counts.entered,2);assert.equal(calls(),1);assert.deepEqual(errors,[]);
  });

  test(kind+' heartbeat cannot reauthorize an expired attempt after contention and actual takeover',async t=>{
    const f=fixture(t),job=claim(f,kind,30),counts=instrument(f,t);
    let clock=10;const now=()=>clock;
    const {proof,calls,scopedChecks}=beginProof(f,t,now);
    const timers=enableBoundIntervals(t);
    const errors:unknown[]=[];
    const stop=await withJobRepositoryFence(f.store,proof,job,now,async()=>
      startJobHeartbeat(f.store,job,now,30,{onUnexpectedError:error=>errors.push(error)}));
    t.after(stop);
    const registration=timers.assertOriginal(job),checks=scopedChecks();
    clock=20;busyTick(f,t,10);assert.equal(counts.busy,1);
    assert.equal(registration.ticks,1);assert.ok(scopedChecks()>checks);
    const afterBusyChecks=scopedChecks();
    clock=40;
    const replacement=kind==='import'?f.peer.claimJob(40,30):f.peer.claimIndexJob(40,30);
    assert.ok(replacement&&replacement.id===job.id&&replacement.token!==job.token);
    const current=f.row(job);
    t.mock.timers.tick(10);
    assert.equal(registration.ticks,2);assert.equal(scopedChecks(),afterBusyChecks);
    assert.deepEqual(f.row(job),current);assert.equal(counts.entered,1);
    assert.ok(f.peer.ownsCurrentJob(replacement,40));
    clock=50;t.mock.timers.tick(10);
    assert.equal(registration.ticks,2);
    assert.deepEqual(f.row(job),current);assert.equal(counts.entered,1);assert.equal(calls(),1);
    assert.equal(errors.length,1);
  });
}

test('still-live job cannot borrow a new visibility proof after the original grant expires during contention',async t=>{
  const f=fixture(t),job=claim(f,'import',3000),counts=instrument(f,t);
  let clock=10;const now=()=>clock;const {proof,calls,scopedChecks}=beginProof(f,t,now,2000);
  const timers=enableBoundIntervals(t);
  const errors:unknown[]=[];
  const stop=await withJobRepositoryFence(f.store,proof,job,now,async()=>
    startJobHeartbeat(f.store,job,now,3000,{onUnexpectedError:error=>errors.push(error)}));
  t.after(stop);
  const registration=timers.assertOriginal(job),checks=scopedChecks();
  const before=f.row(job);
  clock=1010;busyTick(f,t,1000);assert.equal(counts.busy,1);
  assert.equal(registration.ticks,1);assert.ok(scopedChecks()>checks);
  const afterBusyChecks=scopedChecks();
  clock=2010;t.mock.timers.tick(1000);
  assert.equal(registration.ticks,2);assert.ok(scopedChecks()>afterBusyChecks);
  assert.ok(f.peer.ownsCurrentJob(job,clock));
  assert.deepEqual(f.row(job),before);assert.equal(counts.entered,1);assert.equal(calls(),1);
  // No subsequent retry under a different or refreshed proof.
  clock=2020;t.mock.timers.tick(1000);
  assert.equal(registration.ticks,2);
  assert.deepEqual(f.row(job),before);assert.equal(counts.entered,1);assert.equal(errors.length,1);
});

test('index deadline stops renewal even after a transient busy heartbeat',async t=>{
  const f=fixture(t),job=claim(f,'index',30),counts=instrument(f,t);
  let clock=10,expired=false;const now=()=>clock;const {proof,calls,scopedChecks}=beginProof(f,t,now);
  const timers=enableBoundIntervals(t);
  const errors:unknown[]=[];
  const stop=await withJobRepositoryFence(f.store,proof,job,now,async()=>
    startJobHeartbeat(f.store,job,now,30,{expired:()=>expired,onUnexpectedError:error=>errors.push(error)}));
  t.after(stop);
  const registration=timers.assertOriginal(job),checks=scopedChecks();
  const before=f.row(job);
  clock=20;busyTick(f,t,10);assert.equal(counts.busy,1);
  assert.equal(registration.ticks,1);assert.ok(scopedChecks()>checks);
  const afterBusyChecks=scopedChecks();
  expired=true;clock=30;t.mock.timers.tick(10);
  assert.equal(registration.ticks,2);assert.equal(scopedChecks(),afterBusyChecks);
  assert.deepEqual(f.row(job),before);assert.equal(counts.entered,1);
  expired=false;clock=31;t.mock.timers.tick(10);
  assert.equal(registration.ticks,2);
  assert.deepEqual(f.row(job),before);assert.equal(counts.entered,1);assert.equal(calls(),1);assert.deepEqual(errors,[]);
});

test('the real Store false renewal result stops the timer without relying on a visibility callback',t=>{
  const f=fixture(t),job=claim(f,'import',30),counts=instrument(f,t);
  let clock=10;const now=()=>clock;
  const timers=enableBoundIntervals(t);
  const stop=startJobHeartbeat(f.store,job,now,30);t.after(stop);
  const registration=timers.assertUnscoped();
  clock=20;busyTick(f,t,10);assert.equal(counts.busy,1);assert.equal(registration.ticks,1);
  clock=40;const next=f.peer.claimJob(40,30);
  assert.ok(next&&next.id===job.id&&next.token!==job.token);
  const current=f.row(job);t.mock.timers.tick(10);
  assert.deepEqual(counts,{entered:2,busy:1,renewed:0,rejected:1});
  clock=50;t.mock.timers.tick(10);
  assert.equal(registration.ticks,2);
  assert.deepEqual(f.row(job),current);assert.equal(counts.entered,2);
});

test('a nonbusy exception stops the timer and reports the original error exactly once',t=>{
  const f=fixture(t),job=claim(f,'import',30);
  const timers=enableBoundIntervals(t);
  const failure=new Error('unexpected renewal failure');let attempts=0;
  t.mock.method(f.store,'extendLease',()=>{attempts++;throw failure;});
  const errors:unknown[]=[];
  const stop=startJobHeartbeat(f.store,job,()=>20,30,{onUnexpectedError:error=>errors.push(error)});
  t.after(stop);
  const registration=timers.assertUnscoped();
  const before=f.row(job);
  t.mock.timers.tick(10);t.mock.timers.tick(10);
  assert.equal(registration.ticks,1);
  assert.equal(attempts,1);assert.deepEqual(errors,[failure]);assert.deepEqual(f.row(job),before);
});

test('a real importer keeps its heartbeat after SQLite contention during the original pending public observation',async t=>{
  const f=fixture(t),enrolled=f.store.enqueueImport(address,1),counts=instrument(f,t);
  let clock=10;const now=()=>clock;
  let entered!:()=>void,resume!:()=>void;
  const begin=new Promise<void>(resolve=>{entered=resolve;}),gate=new Promise<void>(resolve=>{resume=resolve;});
  let providerCalls=0,remoteCalls=0,captured:JobLease|undefined;
  const originalClaim=f.store.claimJob;
  t.mock.method(f.store,'claimJob',(...args:Parameters<typeof originalClaim>)=>{const job=originalClaim(...args);captured=job;return job;});
  const publicGithub=createPublicGithubClient({fetch:async input=>{
    assert.equal(String(input),'https://api.github.com/repos/acme/workspace');
    providerCalls++;
    if(providerCalls===2){entered();await gate;}
    return Response.json({id:address.upstreamId,owner:{login:address.owner},name:address.name,full_name:'acme/workspace',default_branch:'main',private:false,visibility:'public'});
  }});
  const proof=createRepositoryProofChecker({store:f.store,github:publicGithub,now,monotonicNow:now});
  const scopedChecks=observeProof(t,proof);
  const importer=createImporter({store:f.store,proof,publicGithub,github:createGithubClient({fetch:async()=>{throw Error('unexpected legacy transport');}}),
    gitRoot:f.root,now,leaseMs:30,remoteUrl:()=>{remoteCalls++;throw Error('stale attempt reached Git');}});
  const timers=enableBoundIntervals(t);
  const pending=importer.runOnce().then(value=>({value}),error=>({error}));
  try{
    await Promise.race([begin,pending.then(()=>assert.fail('observation did not suspend'))]);
    assert.ok(captured&&captured.id===enrolled.jobId);
    const registration=timers.assertOriginal(captured),checks=scopedChecks();
    const before=f.row(captured);
    clock=20;busyTick(f,t,10);assert.equal(counts.busy,1);assert.deepEqual(f.row(captured),before);
    assert.equal(registration.ticks,1);assert.ok(scopedChecks()>checks);
    const afterBusyChecks=scopedChecks();
    clock=30;t.mock.timers.tick(10);assert.deepEqual(f.row(captured),{...before,lease_expires_at:60});
    assert.equal(registration.ticks,2);assert.ok(scopedChecks()>afterBusyChecks);
    // Replacement branch rows invalidate the captured original scope before
    // the pending provider returns; no native path or new grant is borrowed.
    f.writer.prepare("UPDATE repositories SET branch='different' WHERE id=?").run(enrolled.repositoryId);
    f.writer.prepare("UPDATE import_jobs SET branch='different' WHERE id=?").run(enrolled.jobId);
  }finally{resume();}
  assert.deepEqual(await pending,{value:true});
  const before=f.row(captured!);const attempts=counts.entered;
  clock=35;t.mock.timers.tick(10);
  assert.equal(timers.assertOriginal(captured!).ticks,2);
  assert.equal(counts.entered,attempts);assert.deepEqual(f.row(captured!),before);
  assert.equal(providerCalls,2);assert.equal(remoteCalls,0);
  assert.ok(readdirSync(f.root).every(name=>name.startsWith('fixture.sqlite')));
});
