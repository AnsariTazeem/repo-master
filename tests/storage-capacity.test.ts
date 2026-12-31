import { deepEqual,equal,ok,rejects,throws } from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync,rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test,type TestContext } from 'node:test';
import { openStore } from '../src/server/store/index.ts';
import { migrations } from '../src/server/store/store.ts';
import { createStorageCapacity,StorageCapacityError,probeStorageCapacity,storageCapacityEnabled,assertStorageCapacity,withStorageReservation,enableStorageCapacity } from '../src/server/capacity/index.ts';
import type { StorageReservationRecord } from '../src/server/store/storage-capacity.ts';
const G=1024n**3n;
const previous='00000000-0000-4000-8000-000000000001';
const current='00000000-0000-4000-8000-000000000002';
const hostId='a'.repeat(64),otherHost='b'.repeat(64);
function setup(t:TestContext){
  const root=mkdtempSync(join(tmpdir(),'repo-master-capacity-')),databasePath=join(root,'state.sqlite'),gitRoot=join(root,'git');
  const a=openStore(databasePath,[]),b=openStore(databasePath,[]);
  t.after(()=>{a.close();b.close();rmSync(root,{recursive:true,force:true});});
  return {root,databasePath,gitRoot,a,b};
}
const stats=(device='fixture-device',freeBytes=64n*G,freeInodes=100_000n)=>({device,freeBytes,totalBytes:64n*G,freeInodes,totalInodes:100_000n});
function makeRecord(extra:Partial<StorageReservationRecord>={}):StorageReservationRecord{
  return {id:randomUUID(),hostId,bootId:current,device:'fixture-device',target:'database',bytes:Number(G),inodes:10,createdAt:1,ownerPid:999_999,...extra};
}
test('v25 appends an isolated storage ledger; old metadata and derived schema remain untouched',t=>{
  const root=mkdtempSync(join(tmpdir(),'repo-master-v25-migration-')),path=join(root,'db.sqlite');
  t.after(()=>rmSync(root,{recursive:true,force:true}));
  const before=new DatabaseSync(path);
  before.exec('PRAGMA foreign_keys=ON');
  for(const migration of migrations.slice(0,24))before.exec(migration);
  before.exec('PRAGMA user_version=24');
  before.exec("INSERT INTO repository_visibility_checks(id,checked_at) VALUES(9,12345)");
  const namespace=before.prepare("SELECT enforced FROM repository_namespace_settings").get()?.enforced;
  before.close();
  const store=openStore(path,[]);
  try{
    const db=new DatabaseSync(path,{readOnly:true});
    try{
      equal(db.prepare('PRAGMA user_version').get()?.user_version,migrations.length);
      equal(db.prepare('SELECT checked_at FROM repository_visibility_checks WHERE id=9').get()?.checked_at,12345);
      equal(db.prepare('SELECT enforced FROM repository_namespace_settings').get()?.enforced,namespace);
      equal(db.prepare('PRAGMA foreign_key_check').all().length,0);
    }finally{db.close();}
    deepEqual(store.getStorageCapacity('fixture-device'),{bytes:0n,inodes:0n});
  }finally{store.close();}
});
test('same physical device shares durable reservations across SQLite handles; own checks exclude only own lease',async t=>{
  const f=setup(t);let s=stats();
  const opts={databasePath:f.databasePath,gitRoot:f.gitRoot,probe:()=>s,identity:{hostId,bootId:current}};
  const first=createStorageCapacity({store:f.a,...opts}),second=createStorageCapacity({store:f.b,...opts});
  let proceed!:()=>void;let ready!:()=>void;
  const started=new Promise<void>(r=>ready=r),gate=new Promise<void>(r=>proceed=r);
  const active=first.withStorageReservation('git',Number(20n*G),100,async lease=>{
    ready();await gate;
    lease.check();first.assertStorageCapacity('database',Number(G),1);
  });
  await started;
  deepEqual(f.b.getStorageCapacity(s.device),{bytes:20n*G,inodes:100n});
  s=stats('fixture-device',24n*G);
  throws(()=>second.assertStorageCapacity('database',0,0),StorageCapacityError);
  await rejects(second.withStorageReservation('database',Number(G),1,async()=>{throw new Error('must not start');}),StorageCapacityError);
  proceed();await active;
  second.assertStorageCapacity('database',Number(G),1);
  deepEqual(f.a.getStorageCapacity(s.device),{bytes:0n,inodes:0n});
});
test('separate devices do not double-charge; Git reservation still requires DB ledger headroom',async t=>{
  const f=setup(t);let database=stats('db-device'),git=stats('git-device');
  const c=createStorageCapacity({store:f.a,databasePath:f.databasePath,gitRoot:f.gitRoot,
    probe:path=>path===f.databasePath?database:git,identity:{hostId,bootId:current}});
  await c.withStorageReservation('git',Number(20n*G),100,async lease=>{
    database=stats('db-device',24n*G);
    c.assertStorageCapacity('database',Number(G),1);
    database=stats('db-device',12n*G);
    throws(()=>lease.check(),StorageCapacityError);
    await rejects(c.withStorageReservation('git',Number(G),1,async()=>{throw new Error('must not start');}),StorageCapacityError);
    deepEqual(f.b.getStorageCapacity('git-device'),{bytes:20n*G,inodes:100n});
    database=stats('db-device');
    git=stats('git-device');
  });
});
test('minimum reserve checks bytes, inodes and unknown filesystems using bigint',t=>{
  const f=setup(t);let s=stats();
  const c=createStorageCapacity({store:f.a,databasePath:f.databasePath,gitRoot:f.gitRoot,probe:()=>s,identity:{hostId,bootId:current}});
  s=stats('fixture-device',64n*G,5000n);
  c.assertStorageCapacity('database',0,0);
  throws(()=>c.assertStorageCapacity('database',0,1),StorageCapacityError);
  s={...s,totalBytes:2n*G,freeBytes:G,freeInodes:100_000n};
  c.assertStorageCapacity('database',0,0);
  throws(()=>c.assertStorageCapacity('database',1,0),StorageCapacityError);
  s={...s,totalInodes:0n,freeInodes:0n};throws(()=>c.assertStorageCapacity('database',0,0),StorageCapacityError);
  s={...stats(),device:'changed-mount'};throws(()=>c.assertStorageCapacity('database',0,0),StorageCapacityError);
});
test('only verified earlier boot on same host may release stranded rows; no PID or wall expiry',t=>{
  const f=setup(t);
  const old=makeRecord({bootId:previous}),live=makeRecord(),foreign=makeRecord({hostId:otherHost,bootId:previous});
  for(const row of [old,live,foreign])f.a.reserveStorageCapacity(row,()=>{});
  createStorageCapacity({store:f.b,databasePath:f.databasePath,gitRoot:f.gitRoot,probe:()=>stats(),identity:{hostId,bootId:current}});
  equal(f.a.storageReservationExists(old),false);
  equal(f.a.storageReservationExists(live),true);equal(f.a.storageReservationExists(foreign),true);
  equal(f.b.releaseStorageCapacity(live.id,otherHost,current),false);
  equal(f.b.releaseStorageCapacity(live.id,hostId,previous),false);
  deepEqual(f.b.getStorageCapacity(live.device),{bytes:2n*G,inodes:20n});
  equal(f.a.releaseStorageCapacity(live.id,hostId,current),true);
});
test('reservation samples physical capacity inside durable transaction; refusal leaves no row',async t=>{
  const f=setup(t);let probes=0,armed=false;
  const c=createStorageCapacity({store:f.a,databasePath:f.databasePath,gitRoot:f.gitRoot,identity:{hostId,bootId:current},
    probe:()=>stats('fixture-device',armed&&++probes>1?12n*G:64n*G)});
  armed=true;
  await rejects(c.withStorageReservation('database',Number(G),1,async()=>{throw new Error('must not start');}),StorageCapacityError);
  deepEqual(f.b.getStorageCapacity('fixture-device'),{bytes:0n,inodes:0n});
  // An assertion is also legal inside an existing ledger write transaction.
  armed=false;
  const row=makeRecord();
  f.a.reserveStorageCapacity(row,()=>c.assertStorageCapacity('database',0,0));
  equal(f.a.releaseStorageCapacity(row.id,row.hostId,row.bootId),true);
});
test('lost reserve aborts work, finally releases only the exact row after operation settles',async t=>{
  const f=setup(t);let s=stats();
  const c=createStorageCapacity({store:f.a,databasePath:f.databasePath,gitRoot:f.gitRoot,probe:()=>s,identity:{hostId,bootId:current}});
  await rejects(c.withStorageReservation('git',Number(G),10,async lease=>{
    ok(c.currentStorageReservation()===lease);
    s=stats('fixture-device',12n*G);
    lease.check();
  }),StorageCapacityError);
  deepEqual(f.b.getStorageCapacity(s.device),{bytes:0n,inodes:0n});
  s=stats();
  await rejects(c.withStorageReservation('git',Number(G),10,async()=>{throw new Error('synthetic aborted child');}),/synthetic aborted child/);
  deepEqual(f.b.getStorageCapacity(s.device),{bytes:0n,inodes:0n});
});
test('nested reservations are independent and escaped async holders cannot reuse released authority',async t=>{
  const f=setup(t);const c=createStorageCapacity({store:f.a,databasePath:f.databasePath,gitRoot:f.gitRoot,probe:()=>stats(),identity:{hostId,bootId:current}});
  let escaped:()=>void=()=>{};
  let verifyEscaped:Promise<unknown>|undefined;
  await c.withStorageReservation('git',Number(20n*G),10,async outer=>{
    await c.withStorageReservation('database',Number(20n*G),10,async inner=>{
      deepEqual(f.b.getStorageCapacity('fixture-device'),{bytes:40n*G,inodes:20n});
      equal(c.currentStorageReservation(),inner);
    });
    equal(c.currentStorageReservation(),outer);
    const later=new Promise<void>(r=>escaped=r);
    verifyEscaped=later.then(()=>c.currentStorageReservation()).catch(error=>error);
  });
  escaped();ok((await verifyEscaped) instanceof StorageCapacityError);
  deepEqual(f.b.getStorageCapacity('fixture-device'),{bytes:0n,inodes:0n});
});
test('global fixture opt-in exposes the same safe contract; real probe follows existing parent',async t=>{
  const f=setup(t);
  equal(storageCapacityEnabled(),false);
  assertStorageCapacity('database',Number(G),1);
  await withStorageReservation('git',1,1,async lease=>lease.check());
  let s=stats();
  const undo=enableStorageCapacity({store:f.a,databasePath:f.databasePath,gitRoot:f.gitRoot,probe:()=>s,identity:{hostId,bootId:current}});
  try{
    equal(storageCapacityEnabled(),true);
    s=stats('fixture-device',12n*G);
    try{assertStorageCapacity('database',0,0);throw new Error('expected 507');}
    catch(error){ok(error instanceof StorageCapacityError);equal(error.code,'storage-full');equal(error.status,507);equal(error.retryAfterSeconds,60);}
  }finally{undo();}
  equal(storageCapacityEnabled(),false);
  const actual=probeStorageCapacity(f.root),future=probeStorageCapacity(join(f.root,'absent','path'));
  equal(actual.device,future.device);ok(actual.totalBytes>0n);ok(actual.totalInodes>0n);
});


test('low disk startup retains previous-boot holds without extra writes; retry reconciles only after physical recovery',async t=>{
  const f=setup(t),old=makeRecord({bootId:previous});
  f.a.reserveStorageCapacity(old,()=>{});
  let s=stats('fixture-device',12n*G);
  const c=createStorageCapacity({store:f.b,databasePath:f.databasePath,gitRoot:f.gitRoot,probe:()=>s,identity:{hostId,bootId:current}});
  equal(f.a.storageReservationExists(old),true);
  throws(()=>c.assertStorageCapacity('database',0,0),StorageCapacityError);
  s=stats();
  await c.withStorageReservation('database',Number(G),1,async()=>{equal(f.a.storageReservationExists(old),false);});
  deepEqual(f.a.getStorageCapacity('fixture-device'),{bytes:0n,inodes:0n});
});

test('optional repository LRU touch skips low reserve and resumes, but never suppresses unrelated write failure',t=>{
  const f=setup(t);
  f.a.enqueueImport({owner:'example',name:'widgets',defaultBranch:'main',branch:'main',upstreamId:7},1);
  const db=new DatabaseSync(f.databasePath);
  const read=()=>db.prepare("SELECT last_used_at FROM repositories WHERE owner='example' AND name='widgets'").get()?.last_used_at;
  let s=stats();
  const undo=enableStorageCapacity({store:f.a,databasePath:f.databasePath,gitRoot:f.gitRoot,probe:()=>s,identity:{hostId,bootId:current}});
  try{
    f.a.touchRepository('example','widgets',100);equal(read(),100);
    s=stats('fixture-device',12n*G);
    f.a.touchRepository('example','widgets',200);equal(read(),100);
    s=stats();
    f.a.touchRepository('example','widgets',300);equal(read(),300);
    db.exec("CREATE TRIGGER unrelated_lru_failure BEFORE UPDATE OF last_used_at ON repositories BEGIN SELECT RAISE(ABORT,'unrelated write failure'); END");
    throws(()=>f.a.touchRepository('example','widgets',400),/unrelated write failure/);
    equal(read(),300);
  }finally{undo();db.close();}
});
