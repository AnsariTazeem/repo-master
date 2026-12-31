import { assertStorageCapacity, StorageCapacityError, storageMetadataBytes, storageMetadataInodes } from '../capacity/index.ts';
import { isStoreBusy, type Store, type JobLease } from '../store/index.ts';
import type { RepositoryProofChecker, VisibilityBinding } from './repository-visibility.ts';
import { assertRepositoryFence, withRepositoryFence, repositoryDataKey } from '../access/index.ts';

type ClaimedJob = JobLease;
export class WorkerAccessLost extends Error {}
export class WorkerAccessPending extends Error {
  readonly retryAfterSeconds: number;
  constructor(retryAfterSeconds=60) {
    super('Repository verification is temporarily unavailable.');
    this.retryAfterSeconds = Number.isFinite(retryAfterSeconds) ? Math.max(1,Math.min(86_400,Math.ceil(retryAfterSeconds))) : 60;
  }
}

export async function withJobRepositoryFence<T>(store: Store, proof: RepositoryProofChecker | undefined, job: ClaimedJob, now: () => number, work: () => Promise<T>): Promise<T> {
  // Post-claim check: avoid proof/provider work if the physical reserve was lost during claiming.
  assertStorageCapacity('database', storageMetadataBytes, storageMetadataInodes);
  // Unconfigured worker libraries are retained for controlled fixtures only.
  if (!proof) return work();
  const owns = () => store.ownsCurrentJob(job, now());
  if (!job.artifactKey || !job.upstreamId || !owns()) throw new WorkerAccessLost();
  const binding: VisibilityBinding = { repositoryId: job.repositoryId, owner: job.owner, name: job.name, artifactKey: job.artifactKey, upstreamId: job.upstreamId };
  const decision = await proof.acquire(binding, { background: true });
  if (!owns() || decision.state === 'denied') throw new WorkerAccessLost();
  if (decision.state !== 'verified') throw new WorkerAccessPending(decision.retryAfterSeconds);
  const assert = () => {
    if (!owns()) throw new WorkerAccessLost();
    if (!proof.isCurrent(decision)) throw new WorkerAccessPending();
  };
  return withRepositoryFence({ repository: job.owner + '/' + job.name, dataKey: repositoryDataKey(job), assert, signal: proof.deadline(decision) }, work);
}

/** Renew the original job only. A transient SQLite lock does not prove
 * lease loss; the next existing interval must recheck the same scope and
 * compare-and-swap the still-live attempt. Never start a new grant or timer. */
export function startJobHeartbeat(store: Store, job: ClaimedJob, now: () => number, leaseMs: number, {
  expired = () => false, onUnexpectedError,
}: { expired?: () => boolean; onUnexpectedError?: (error: unknown) => void } = {}): () => void {
  let stopped=false;
  const stop=()=>{
    if(stopped)return;
    stopped=true;
    clearInterval(timer);
  };
  const timer=setInterval(()=>{
    if(stopped)return;
    try{
      if(expired()){stop();return;}
      assertRepositoryFence();
      if(!store.extendLease(job,now,leaseMs))stop();
    }catch(error){
      if(isStoreBusy(error))return;
      stop();
      onUnexpectedError?.(error);
    }
  },Math.max(1,Math.floor(leaseMs/3)));
  return stop;
}

function sqliteDiskFull(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const { code, errcode } = error as {code?:unknown;errcode?:unknown};
  return code === 'SQLITE_FULL' || (typeof errcode === 'number' && (errcode & 0xff) === 13);
}

export const isWorkerStorageCapacityError = (error: unknown): boolean => error instanceof StorageCapacityError || sqliteDiskFull(error);

/** Unknown upstream or an expired original grant pauses a job; it is not a failed analysis or a fresh grant. */
export function handleWorkerAccessError(error: unknown, store: Store, proof: RepositoryProofChecker | undefined, job: ClaimedJob, now: () => number): boolean {
  if(error instanceof WorkerAccessLost)return true;
  if (isWorkerStorageCapacityError(error)) {
    // Capacity backpressure never consumes a failed analysis attempt. If the
    // original generation/lease was lost, never alter the replacement job.
    if (!proof || store.ownsCurrentJob(job, now())) {
      const retry = error instanceof StorageCapacityError ? error.retryAfterSeconds : 60;
      try { store.releaseJob(job, now() + retry * 1000,now); }
      catch (writeError) {
        // At actual ENOSPC no metadata update can be promised. Leave the
        // original lease to expire rather than purging or retrying writes.
        if (!sqliteDiskFull(writeError) && !isStoreBusy(writeError) && !(writeError instanceof StorageCapacityError)) throw writeError;
      }
    }
    return true;
  }
  if (!proof) return false;
  if (!store.ownsCurrentJob(job, now())) return true;
  if (error instanceof WorkerAccessPending) {
    store.releaseJob(job, now() + error.retryAfterSeconds * 1000,now);
    return true;
  }
  return false;
}
