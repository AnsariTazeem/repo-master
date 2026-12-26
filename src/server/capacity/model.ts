export type StorageTarget = 'database' | 'git';
export interface StorageReservationRecord {
  readonly id:string;
  readonly hostId:string;
  readonly bootId:string;
  readonly device:string;
  readonly target:StorageTarget;
  readonly bytes:number;
  readonly inodes:number;
  readonly ownerPid:number;
  readonly createdAt:number;
}
export interface StorageCapacityOutstanding {
  readonly bytes:bigint;
  readonly inodes:bigint;
}
export const storageReservationIdPattern=/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const host=/^[0-9a-f]{64}$/;

export const maxStorageReservationBytes=1024**4;
export const maxStorageReservationInodes=1_000_000_000;
export const validStorageIdentity=(hostId:string,bootId:string)=>host.test(hostId)&&storageReservationIdPattern.test(bootId);
