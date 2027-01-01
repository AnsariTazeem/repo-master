import type { MergeInventory, MergeRecord, RepositorySummary } from './api.ts';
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

/** Counts already recorded for the selected change in the exact current comparison. */
export function recordedMapLineCounts(
  inventory: MergeInventory | undefined,
  repositoryId: string,
  merge: Pick<MergeRecord, 'number' | 'before' | 'landed' | 'status' | 'basis'> | undefined,
  file: ChangedPath | undefined,
) {
  if (!merge || (merge.status !== undefined && merge.status !== 'ready') || merge.basis === 'submitted-patch' ||
      !file || (file.status !== 'A' && file.status !== 'M' && file.status !== 'D') ||
      inventory?.state !== 'available' || inventory.repository !== repositoryId || inventory.merge !== merge.number ||
      inventory.comparison.before !== merge.before || inventory.comparison.landed !== merge.landed ||
      !isPinnedRevision(merge.before) || !isPinnedRevision(merge.landed)) return undefined;
  const counts = inventory.lineCounts;
  if (!counts || !Object.hasOwn(counts, file.path)) return undefined;
  const value = counts[file.path];
  if (!value || !Object.hasOwn(value, 'added') || !Object.hasOwn(value, 'removed') ||
      !Number.isSafeInteger(value.added) || value.added < 0 ||
      !Number.isSafeInteger(value.removed) || value.removed < 0) return undefined;
  const total = value.added + value.removed;
  // Numstat records binary changes as zero, just like text changes without line edits.
  // Preserve the patch reader's distinction in those cases rather than guessing.
  return Number.isSafeInteger(total) && total > 0 ? value : undefined;
}
