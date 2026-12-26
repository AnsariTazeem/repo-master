import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, readFileSync, realpathSync, statSync, statfsSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { RetryableAppError } from '../errors.ts';
import {
  maxStorageReservationBytes, maxStorageReservationInodes, validStorageIdentity,
  type StorageTarget, type StorageReservationRecord, type StorageCapacityOutstanding,
} from './model.ts';

export * from './model.ts';
export const storageGitPackFileBytes=64*1024*1024;
export const storageGitReservationBytes=3*storageGitPackFileBytes+16*1024*1024;
export const storageGitReservationInodes=512;
export const storageMetadataBytes=2*1024*1024;
export const storageMetadataInodes=8;
const MiB=1024n*1024n,GiB=1024n*MiB;

export class StorageCapacityError extends RetryableAppError {
  constructor() {
    super('storage-full','Server storage capacity is temporarily unavailable.',60);
    this.name='StorageCapacityError';
  }
}
export interface StorageCapacitySample {
  device:string;
  freeBytes:bigint;
  totalBytes:bigint;
  freeInodes:bigint;
  totalInodes:bigint;
}
type Identity = {hostId:string;bootId:string};
export interface CapacityStore {
  getStorageCapacity(device:string,excludeId?:string):StorageCapacityOutstanding;
  reserveStorageCapacity(record:StorageReservationRecord,validate:(outstanding:StorageCapacityOutstanding)=>void):void;
  storageReservationExists(record:Pick<StorageReservationRecord,'id'|'hostId'|'bootId'|'device'>):boolean;
  releaseStorageCapacity(id:string,hostId:string,bootId:string):boolean;
  cleanupPreviousStorageBoot(hostId:string,bootId:string):number;
}
export interface StorageCapacityOptions {
  store:CapacityStore;
  databasePath:string;
  gitRoot:string;
  /** Explicit synthetic filesystem/host capability used only by controlled tests. */
  probe?:(path:string)=>StorageCapacitySample;
  identity?:Identity;
}
export interface StorageReservationLease {
  readonly target:StorageTarget;
  readonly bytes:number;
  readonly inodes:number;
  /** Check actual reserve again before/after bounded work and during streaming writes. */
  check():void;
}
type Active = {record:StorageReservationRecord;lease:StorageReservationLease;released:boolean};
const max=(a:bigint,b:bigint)=>a>b?a:b;
const ceil=(n:bigint,d:bigint)=>(n+d-1n)/d;
const validInteger=(n:number,bound:number)=>Number.isSafeInteger(n)&&n>=0&&n<=bound;
const sameDevice=(a:StorageCapacitySample,b:StorageCapacitySample)=>a.device===b.device;
function localIdentity():Identity{
  // Normal deployment is a single Linux host. Hash the stable machine ID; raw
  // machine identity, device IDs and absolute paths are never returned publicly.
  const machine=readFileSync('/etc/machine-id','utf8').trim();
  if(!/^[0-9a-f]{32}$/i.test(machine))throw new StorageCapacityError();
  const hostId=createHash('sha256').update('repo-master-storage-host-v1').update(machine.toLowerCase()).digest('hex');
  const bootId=readFileSync('/proc/sys/kernel/random/boot_id','utf8').trim().toLowerCase();
  if(!validStorageIdentity(hostId,bootId))throw new StorageCapacityError();
  return {hostId,bootId};
}
/** Resolve a not-yet-created storage location to its nearest existing actual
 * filesystem. Re-probe after allocation/mount changes; never guess from path prefix. */
export function probeStorageCapacity(path:string):StorageCapacitySample{
  let candidate=resolve(path);
  while(!existsSync(candidate)){
    const parent=dirname(candidate);
    if(parent===candidate)throw new StorageCapacityError();
    candidate=parent;
  }
  const actual=realpathSync(candidate);
  const before=statSync(actual,{bigint:true});
  const fs=statfsSync(actual,{bigint:true});
  const after=statSync(actual,{bigint:true});
  if(before.dev!==after.dev)throw new StorageCapacityError();
  return {
    device:'dev:'+String(after.dev),
    freeBytes:fs.bavail*fs.bsize,
    totalBytes:fs.blocks*fs.bsize,
    freeInodes:fs.ffree,
    totalInodes:fs.files,
  };
}
function requireSample(s:StorageCapacitySample):StorageCapacitySample{
  if(!s||typeof s.device!=='string'||!s.device||
    ![s.freeBytes,s.totalBytes,s.freeInodes,s.totalInodes].every(x=>typeof x==='bigint')||
    s.totalBytes<=0n||s.totalInodes<=0n||s.freeBytes<0n||s.freeBytes>s.totalBytes||
    s.freeInodes<0n||s.freeInodes>s.totalInodes)throw new StorageCapacityError();
  return s;
}
function requireAmounts(bytes:number,inodes:number):void{
  if(!validInteger(bytes,maxStorageReservationBytes)||!validInteger(inodes,maxStorageReservationInodes))throw new StorageCapacityError();
}
function requireRoom(s:StorageCapacitySample,outstanding:StorageCapacityOutstanding,bytes:number,inodes:number):void{
  // Actual bavail excludes privileged block reserve. Keep our independent 20%
  // (or 1 GiB on smaller disks) and a 5% inode floor before any new obligation.
  const byteFloor=max(GiB,ceil(s.totalBytes,5n)),inodeFloor=max(4096n,ceil(s.totalInodes,20n));
  if(outstanding.bytes<0n||outstanding.inodes<0n||
    s.freeBytes<byteFloor+outstanding.bytes+BigInt(bytes)||
    s.freeInodes<inodeFloor+outstanding.inodes+BigInt(inodes))throw new StorageCapacityError();
}
const capacityError=<T>(work:()=>T):T=>{
  try{return work();}catch(error){if(error instanceof StorageCapacityError)throw error;throw new StorageCapacityError();}
};

/** An instance can be isolated in tests. All instances on the same database use
 * the same durable ledger, never per-process free-space assumptions. */
export function createStorageCapacity({store,databasePath,gitRoot,probe=probeStorageCapacity,identity}:StorageCapacityOptions){
  const machine=capacityError(()=>identity??localIdentity());
  if(!validStorageIdentity(machine.hostId,machine.bootId))throw new StorageCapacityError();
  const paths:Record<StorageTarget,string>={database:resolve(databasePath),git:resolve(gitRoot)};
  const active=new AsyncLocalStorage<Active>();
  const expectedDevices:Record<StorageTarget,string>=capacityError(()=>({database:requireSample(probe(paths.database)).device,git:requireSample(probe(paths.git)).device}));
  const sample=(target:StorageTarget)=>{
    const now=requireSample(probe(paths[target]));
    if(now.device!==expectedDevices[target])throw new StorageCapacityError();
    return now;
  };
  // Earlier same-host boot is the only automatic stale-reservation cleanup.
  // A low disk may not have room even for its tiny ledger transaction. In that
  // case retain the old obligations and allow read-only runtime startup;
  // guarded writes still use physical capacity and all outstanding receipts.
  let bootReconciled=false;
  function reconcilePreviousBoot():void{
    if(bootReconciled)return;
    try{
      requireRoom(sample('database'),{bytes:0n,inodes:0n},storageMetadataBytes,storageMetadataInodes);
      store.cleanupPreviousStorageBoot(machine.hostId,machine.bootId);
      bootReconciled=true;
    }catch{/* deliberately retain unknown obligations and retry when admitting new work */}
  }
  reconcilePreviousBoot();

  function exact(a:Active):void{
    if(a.released||!store.storageReservationExists(a.record))throw new StorageCapacityError();
  }
  function check(a:Active):void{
    capacityError(()=>{
      exact(a);
      const now=sample(a.record.target);
      if(now.device!==a.record.device)throw new StorageCapacityError();
      // Actual free bytes already reflect allocation done by this lease. Retain
      // reserve+all OTHER obligations; don't double-count this already reserved
      // operation. The operation itself enforces its independent hard write cap.
      requireRoom(now,store.getStorageCapacity(now.device,a.record.id),0,0);
      if(a.record.target==='git'&&now.device!==expectedDevices.database){
        const ledger=sample('database');
        requireRoom(ledger,store.getStorageCapacity(ledger.device),storageMetadataBytes,storageMetadataInodes);
      }
    });
  }
  function assert(target:StorageTarget,bytes:number,inodes:number=1):void{
    capacityError(()=>{
      requireAmounts(bytes,inodes);
      const now=sample(target),own=active.getStore();
      if(own)exact(own);
      requireRoom(now,store.getStorageCapacity(now.device,own?.record.device===now.device?own.record.id:undefined),bytes,inodes);
    });
  }
  async function withReservation<T>(target:StorageTarget,bytes:number,inodes:number,work:(lease:StorageReservationLease)=>Promise<T>):Promise<T>{
    const a=capacityError(()=>{
      requireAmounts(bytes,inodes);
      if(bytes+inodes===0)throw new StorageCapacityError();
      const parent=active.getStore();
      if(parent)exact(parent);
      reconcilePreviousBoot();
      const initial=sample(target);
      const record:StorageReservationRecord={
        ...machine,id:randomUUID(),device:initial.device,target,bytes,inodes,ownerPid:process.pid,createdAt:Date.now(),
      };
      // This callback runs inside BEGIN IMMEDIATE, after acquiring SQLite's
      // cross-process write lock and immediately before durable insertion.
      store.reserveStorageCapacity(record,outstanding=>{
        const fresh=sample(target);
        if(!sameDevice(fresh,initial))throw new StorageCapacityError();
        if(target==='database'||fresh.device===expectedDevices.database){
          requireRoom(fresh,outstanding,bytes+storageMetadataBytes,inodes+storageMetadataInodes);
        }else{
          requireRoom(fresh,outstanding,bytes,inodes);
          const ledger=sample('database');
          requireRoom(ledger,store.getStorageCapacity(ledger.device),storageMetadataBytes,storageMetadataInodes);
        }
      });
      const entry:Active={record,released:false,lease:Object.freeze({target,bytes,inodes,check:()=>check(entry)})};
      return entry;
    });
    let completed=false;
    try{
      // Check after commit as well: the ledger's own WAL growth and an external
      // filesystem allocation may have changed the available reserve.
      check(a);
      const value=await active.run(a,()=>work(a.lease));
      check(a);
      completed=true;
      return value;
    }finally{
      a.released=true;
      try{
        if(!store.releaseStorageCapacity(a.record.id,a.record.hostId,a.record.bootId))throw new StorageCapacityError();
      }catch{
        // The durable record remains a conservative HOLD if release is uncertain.
        // Do not mask an existing authorization/work failure with a cleanup error.
        if(completed)throw new StorageCapacityError();
      }
    }
  }
  const current=():Readonly<StorageReservationLease>|undefined=>{
    const own=active.getStore();
    if(!own)return undefined;
    capacityError(()=>exact(own));return own.lease;
  };
  return {assertStorageCapacity:assert,withStorageReservation:withReservation,currentStorageReservation:current};
}
let installed:ReturnType<typeof createStorageCapacity>|undefined;
/** Installed by production entrypoints once; fixture-only cleanup does not clear durable reservations. */
export function enableStorageCapacity(options:StorageCapacityOptions):()=>void{
  if(installed)throw new Error('Storage capacity is already configured.');
  const next=createStorageCapacity(options);installed=next;
  return ()=>{if(installed===next)installed=undefined;};
}
export const storageCapacityEnabled=()=>installed!==undefined;
export const currentStorageReservation=()=>installed?.currentStorageReservation();
export function assertStorageCapacity(target:StorageTarget,bytes:number,inodes:number=1):void{
  installed?.assertStorageCapacity(target,bytes,inodes);
}
export function withStorageReservation<T>(target:StorageTarget,bytes:number,inodes:number,work:(lease:StorageReservationLease)=>Promise<T>):Promise<T>{
  return installed?installed.withStorageReservation(target,bytes,inodes,work):work(Object.freeze({target,bytes,inodes,check(){}}));
}
