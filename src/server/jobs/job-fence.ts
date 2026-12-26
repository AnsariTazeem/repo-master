import type { Store } from '../store/index.ts';
import type { RepositoryProofChecker, VisibilityBinding } from './repository-visibility.ts';
import { withRepositoryFence, repositoryDataKey } from '../repositories/operation-scope.ts';

type ClaimedJob = { id: number; token: string; repositoryId: number; owner: string; name: string; artifactKey?: string; upstreamId?: number };
export class WorkerAccessLost extends Error {}
export class WorkerAccessPending extends Error {}

export async function withJobRepositoryFence<T>(store: Store, proof: RepositoryProofChecker | undefined, job: ClaimedJob, now: () => number, work: () => Promise<T>): Promise<T> {
  // Unconfigured worker libraries are retained for controlled fixtures only.
  if (!proof) return work();
  const owns = () => store.ownsCurrentJob(job, now());
  if (!job.artifactKey || !job.upstreamId || !owns()) throw new WorkerAccessLost();
  const binding: VisibilityBinding = { repositoryId: job.repositoryId, owner: job.owner, name: job.name, artifactKey: job.artifactKey, upstreamId: job.upstreamId };
  const decision = await proof.acquire(binding, { background: true });
  if (!owns() || decision.state === 'denied') throw new WorkerAccessLost();
  if (decision.state !== 'verified') throw new WorkerAccessPending();
  const assert = () => {
    if (!owns()) throw new WorkerAccessLost();
    if (!proof.isCurrent(decision)) throw new WorkerAccessPending();
  };
  return withRepositoryFence({ repository: job.owner + '/' + job.name, dataKey: repositoryDataKey(job), assert, signal: proof.deadline(decision) }, work);
}

/** Unknown upstream or an expired original grant pauses a job; it is not a failed analysis or a fresh grant. */
export function handleWorkerAccessError(error: unknown, store: Store, proof: RepositoryProofChecker | undefined, job: ClaimedJob, now: () => number): boolean {
  if (!proof) return false;
  if (error instanceof WorkerAccessLost || !store.ownsCurrentJob(job, now())) return true;
  if (error instanceof WorkerAccessPending) {
    store.releaseJob(job, now() + 60_000);
    return true;
  }
  return false;
}
