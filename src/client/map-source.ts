import type { MergeRecord } from './api.ts';
import type { ChangedPath } from '../server/git/landed-changes.ts';
import type { NodeStatus } from './graph-3d.ts';

/** A branch-context file and a path evidenced in a PR don't necessarily describe the same snapshot. */
export function mapFileSource(branchHead: string, status: NodeStatus, merge?: Pick<MergeRecord,'before'|'landed'|'basis'>, change?: ChangedPath['status']) {
  if (!merge || status === 'other') return { label: 'Branch head', revision: branchHead };
  if (!change) return { label: 'PR source evidence', revision: undefined };
  const deleted = change === 'D', submitted = merge.basis === 'submitted-patch';
  return { label: deleted ? (submitted ? 'Submitted base' : 'Before merge') : (submitted ? 'Submitted head' : 'Landed revision'),
    revision: deleted ? merge.before : merge.landed };
}
