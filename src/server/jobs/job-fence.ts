import { assertStorageCapacity, StorageCapacityError, storageMetadataBytes, storageMetadataInodes } from '../capacity/index.ts';
import { isStoreBusy, type Store } from '../store/index.ts';
import type { RepositoryProofChecker, VisibilityBinding } from './repository-visibility.ts';
import { withRepositoryFence, repositoryDataKey } from '../access/index.ts';

type ClaimedJob = { id: number; token: string; repositoryId: number; owner: string; name: string; artifactKey?: string; upstreamId?: number };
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

function sqliteDiskFull(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const { code, errcode } = error as {code?:unknown;errcode?:unknown};
  return code === 'SQLITE_FULL' || (typeof errcode === 'number' && (errcode & 0xff) === 13);
}

export const isWorkerStorageCapacityError = (error: unknown): boolean => error instanceof StorageCapacityError || sqliteDiskFull(error);

/** Unknown upstream or an expired original grant pauses a job; it is not a failed analysis or a fresh grant. */
export function handleWorkerAccessError(error: unknown, store: Store, proof: RepositoryProofChecker | undefined, job: ClaimedJob, now: () => number): boolean {
  if (isWorkerStorageCapacityError(error)) {
    // Capacity backpressure never consumes a failed analysis attempt. If the
    // original generation/lease was lost, never alter the replacement job.
    if (!proof || store.ownsCurrentJob(job, now())) {
      const retry = error instanceof StorageCapacityError ? error.retryAfterSeconds : 60;
      try { store.releaseJob(job, now() + retry * 1000); }
      catch (writeError) {
        // At actual ENOSPC no metadata update can be promised. Leave the
        // original lease to expire rather than purging or retrying writes.
        if (!sqliteDiskFull(writeError) && !isStoreBusy(writeError) && !(writeError instanceof StorageCapacityError)) throw writeError;
      }
    }
    return true;
  }
  if (!proof) return false;
  if (error instanceof WorkerAccessLost || !store.ownsCurrentJob(job, now())) return true;
  if (error instanceof WorkerAccessPending) {
    store.releaseJob(job, now() + error.retryAfterSeconds * 1000);
    return true;
  }
  return false;
}
