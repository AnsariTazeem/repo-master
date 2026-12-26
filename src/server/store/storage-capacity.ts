import type { DatabaseSync } from 'node:sqlite';

/** Add only a reservation ledger. Historical repository/derived tables and one-way
 * v24 namespace enforcement are deliberately untouched by this migration. */
export const storageCapacityMigration = `
  CREATE TABLE storage_capacity_reservations (
    id TEXT PRIMARY KEY,
    host_id TEXT NOT NULL,
    boot_id TEXT NOT NULL,
    device TEXT NOT NULL,
    target TEXT NOT NULL CHECK(target IN ('database','git')),
    bytes INTEGER NOT NULL CHECK(bytes>=0 AND bytes<=1099511627776),
    inodes INTEGER NOT NULL CHECK(inodes>=0 AND inodes<=1000000000),
    owner_pid INTEGER NOT NULL CHECK(owner_pid>0),
    created_at INTEGER NOT NULL CHECK(created_at>=0),
    CHECK(bytes>0 OR inodes>0)
  );
  CREATE INDEX storage_capacity_device ON storage_capacity_reservations(device);
  CREATE INDEX storage_capacity_boot ON storage_capacity_reservations(host_id,boot_id);
`;

import { storageReservationIdPattern as uuid, maxStorageReservationBytes, maxStorageReservationInodes, validStorageIdentity,
  type StorageReservationRecord, type StorageCapacityOutstanding } from '../capacity/index.ts';
export type { StorageTarget, StorageReservationRecord, StorageCapacityOutstanding } from '../capacity/index.ts';
const devicePattern=/^[A-Za-z0-9_.:-]{1,128}$/;
const integer=(n:number,max:number)=>Number.isSafeInteger(n)&&n>=0&&n<=max;

/** The calling Store supplies BEGIN IMMEDIATE for reserve/release/reboot cleanup.
 * Read totals can also run inside an existing publication transaction. */
export function createStorageCapacityLedger(db:DatabaseSync) {
  const insert=db.prepare(`INSERT INTO storage_capacity_reservations
    (id,host_id,boot_id,device,target,bytes,inodes,owner_pid,created_at)
    VALUES(?,?,?,?,?,?,?,?,?)`);
  const totals=db.prepare(`SELECT COALESCE(SUM(bytes),0) bytes,COALESCE(SUM(inodes),0) inodes
    FROM storage_capacity_reservations WHERE device=? AND (? IS NULL OR id<>?)`);
  totals.setReadBigInts(true);
  const count=db.prepare('SELECT COUNT(*) count FROM storage_capacity_reservations');
  const exists=db.prepare('SELECT 1 AS present FROM storage_capacity_reservations WHERE id=? AND host_id=? AND boot_id=? AND device=?');
  const release=db.prepare('DELETE FROM storage_capacity_reservations WHERE id=? AND host_id=? AND boot_id=?');
  const olderBoots=db.prepare('DELETE FROM storage_capacity_reservations WHERE host_id=? AND boot_id<>?');
  function getStorageCapacity(device:string,excludeId?:string):StorageCapacityOutstanding{
    if(!devicePattern.test(device)||(excludeId!==undefined&&!uuid.test(excludeId)))throw new Error('Invalid storage capacity address.');
    const row=totals.get(device,excludeId??null,excludeId??null)!;
    return {bytes:BigInt(row.bytes as bigint),inodes:BigInt(row.inodes as bigint)};
  }
  function reserveStorageCapacity(record:StorageReservationRecord,validate:(outstanding:StorageCapacityOutstanding)=>void):void{
    if(!uuid.test(record.id)||!validStorageIdentity(record.hostId,record.bootId)||!devicePattern.test(record.device)||
      !['database','git'].includes(record.target)||!integer(record.bytes,maxStorageReservationBytes)||!integer(record.inodes,maxStorageReservationInodes)||
      record.bytes+record.inodes===0||!integer(record.ownerPid,Number.MAX_SAFE_INTEGER)||record.ownerPid===0||
      !integer(record.createdAt,Number.MAX_SAFE_INTEGER))throw new Error('Invalid storage reservation.');
    if(!db.isTransaction)throw new Error('Storage reservations require a durable write transaction.');
    // Hard bound on durable bookkeeping. Never discard a reservation to admit work.
    if(Number(count.get()!.count)>=4096)throw new Error('Storage reservation ledger is full.');
    validate(getStorageCapacity(record.device));
    insert.run(record.id,record.hostId,record.bootId,record.device,record.target,record.bytes,record.inodes,record.ownerPid,record.createdAt);
  }
  function storageReservationExists(record:Pick<StorageReservationRecord,'id'|'hostId'|'bootId'|'device'>):boolean{
    if(!uuid.test(record.id)||!validStorageIdentity(record.hostId,record.bootId)||!devicePattern.test(record.device))return false;
    return !!exists.get(record.id,record.hostId,record.bootId,record.device);
  }
  function releaseStorageCapacity(id:string,hostId:string,bootId:string):boolean{
    if(!uuid.test(id)||!validStorageIdentity(hostId,bootId))throw new Error('Invalid storage reservation owner.');
    if(!db.isTransaction)throw new Error('Storage release requires a durable write transaction.');
    return Number(release.run(id,hostId,bootId).changes)===1;
  }
  function cleanupPreviousStorageBoot(hostId:string,bootId:string):number{
    if(!validStorageIdentity(hostId,bootId))throw new Error('Invalid storage boot identity.');
    if(!db.isTransaction)throw new Error('Storage recovery requires a durable write transaction.');
    // Only a previous kernel boot on this same known host certifies processes
    // cannot survive. A stale PID, expired lease or different host never does.
    return Number(olderBoots.run(hostId,bootId).changes);
  }
  return {getStorageCapacity,reserveStorageCapacity,storageReservationExists,releaseStorageCapacity,cleanupPreviousStorageBoot};
}
