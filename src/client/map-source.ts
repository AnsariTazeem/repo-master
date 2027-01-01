import type { MergeRecord, RepositorySummary } from './api.ts';
import { isPinnedRevision } from './impact-proof.ts';
import type { ChangedPath } from '../server/git/landed-changes.ts';
import type { NodeStatus } from './graph-3d.ts';

/** A branch-context file and a path evidenced in a PR don't necessarily describe the same snapshot. */
export function mapFileSource(recordedRevision: string, status: NodeStatus, merge?: Pick<MergeRecord,'before'|'landed'|'basis'>, change?: ChangedPath['status']) {
  if (!merge || status === 'other') return { label: 'Recorded revision', revision: recordedRevision };
  if (!change) return { label: 'PR source evidence', revision: undefined };
  const deleted = change === 'D', submitted = merge.basis === 'submitted-patch';
  return { label: deleted ? (submitted ? 'Submitted base' : 'Before merge') : (submitted ? 'Submitted head' : 'Landed revision'),
    revision: deleted ? merge.before : merge.landed };
}

/** External navigation must retain the exact recorded snapshot instead of following a moving branch. */
export function pinnedSourceUrl(repository: Pick<RepositorySummary,'owner'|'name'>, revision: string, path: string): string | undefined {
  if (!/^[A-Za-z0-9][A-Za-z0-9-]{0,38}$/.test(repository.owner) || !/^[A-Za-z0-9_.-]{1,100}$/.test(repository.name) ||
      repository.name === '.' || repository.name === '..' || !isPinnedRevision(revision)) return undefined;
  const parts = path.split('/');
  if (parts.some((part) => !part || part === '.' || part === '..' || /[\u0000-\u001f\u007f\\]/.test(part))) return undefined;
  try { return 'https://github.com/' + [repository.owner, repository.name, 'blob', revision, ...parts].map(encodeURIComponent).join('/'); }
  catch { return undefined; }
}
