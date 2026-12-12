import type { ChatAnswer, MergeRecord, RepositorySummary } from './api.ts';

export type ImportView =
  | { kind: 'pending'; stage: string }
  | { kind: 'rate-limited'; reason: string; resetAt?: string }
  | { kind: 'failed'; reason: string }
  | { kind: 'ready'; note?: string };

/** Joins names as "A", "A and B" or "A, B and C". */
const joinNames = (names: string[]) => (names.length > 1 ? `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}` : names[0]);

/** One line per coverage limit. Languages without symbol support share a single line, and repeated lines appear once. */
export function coverageBullets(limits: readonly { kind: string; language?: string; detail: string }[]): string[] {
  const languages: string[] = [];
  const bullets: string[] = [];
  let languageSlot = -1;
  for (const limit of limits) {
    if (limit.kind === 'unindexed-language' && limit.language && limit.language !== 'Unrecognized files') {
      if (!languages.includes(limit.language)) languages.push(limit.language);
      if (languageSlot < 0) languageSlot = bullets.push('') - 1;
    } else if (!bullets.includes(limit.detail)) {
      bullets.push(limit.detail);
    }
  }
  if (languageSlot >= 0) {
    bullets[languageSlot] = `Symbol traversal is unavailable for ${joinNames(languages)}; these changes stay file-level.`;
  }
  return bullets;
}

/** The ISO time a rate-limit message says the import will resume, if it names one. */
export function rateLimitReset(reason?: string): string | undefined {
  const match = reason?.match(/after (\d{4}-\d{2}-\d{2}T[\d:.]+Z)/);
  return match && !Number.isNaN(Date.parse(match[1])) ? match[1] : undefined;
}

const isRateLimited = (reason?: string) => !!reason && /rate limit/i.test(reason);

/** What a person sees for an import: its stage, why it failed, or when a rate limit lifts. */
export const loadingMerges = (progress?: { done: number; total: number }) =>
  progress && progress.total > 0 ? `Loading merges (${progress.done} of ${progress.total})` : 'Loading merges';

export function importView(repository: Pick<RepositorySummary, 'status' | 'failureReason' | 'mergeProgress' | 'queuePosition'>): ImportView {
  const { status, failureReason, queuePosition } = repository;
  if (status === 'failed') return { kind: 'failed', reason: failureReason ?? 'The import failed.' };
  if (isRateLimited(failureReason) && (status === 'queued' || status === 'importing' || status === 'browsable')) {
    const resetAt = rateLimitReset(failureReason);
    return { kind: 'rate-limited', reason: failureReason!, ...(resetAt ? { resetAt } : {}) };
  }
  if (status === 'queued') {
    return { kind: 'pending', stage: queuePosition && queuePosition > 1 ? `Waiting to start, number ${queuePosition} in the queue` : 'Waiting to start' };
  }
  if (status === 'browsable') return { kind: 'pending', stage: loadingMerges(repository.mergeProgress) };
  if (status === 'importing') return { kind: 'pending', stage: 'Reading merged pull requests' };
  return { kind: 'ready', ...(status === 'partial' && failureReason ? { note: failureReason } : {}) };
}

/** A reset time such as `12:30 UTC on 8 Dec`, or undefined for an unparseable value. */
export function formatResetTime(iso: string): string | undefined {
  const time = new Date(iso);
  if (Number.isNaN(time.getTime())) return undefined;
  const month = time.toLocaleString('en-GB', { month: 'short', timeZone: 'UTC' });
  const clock = `${String(time.getUTCHours()).padStart(2, '0')}:${String(time.getUTCMinutes()).padStart(2, '0')}`;
  return `${clock} UTC on ${time.getUTCDate()} ${month}`;
}

/** "Waiting for GitHub until 12:30 UTC" for a stored rate-limit reason; undefined when the reason is not a rate limit. */
export function waitingForGithub(reason?: string): string | undefined {
  if (!isRateLimited(reason)) return undefined;
  const iso = rateLimitReset(reason);
  const clock = iso ? formatResetTime(iso)?.split(' on ')[0] : undefined;
  return clock ? `Waiting for GitHub until ${clock}` : 'Waiting for GitHub to reset its limit';
}

const settled = (merge: Pick<MergeRecord, 'status'>) => merge.status !== 'queued' && merge.status !== 'importing';

/** How many listed merges have finished importing. `total` is 0 when nothing is listed. */
export function mergeProgress(merges: readonly Pick<MergeRecord, 'status'>[]) {
  const done = merges.filter(settled).length;
  const total = merges.length;
  return { done, total, percent: total ? Math.round((done / total) * 100) : 0, complete: done === total };
}

export type MergeView =
  | { kind: 'indexing'; stage: string }
  | { kind: 'unavailable'; reason: string }
  | { kind: 'partial'; missing: string }
  | { kind: 'ready' };

/** The state of one merge: still indexing, unavailable with a reason, or ready with possibly partial coverage. */
export function mergeView(merge: Pick<MergeRecord, 'status' | 'reason' | 'label'>): MergeView {
  if (merge.status === 'queued') return { kind: 'indexing', stage: 'Waiting to be indexed' };
  if (merge.status === 'importing') return { kind: 'indexing', stage: 'Reading the changed files' };
  if (merge.status === 'failed') return { kind: 'unavailable', reason: merge.reason ?? 'This merge could not be imported.' };
  if (merge.status === 'partial') {
    return { kind: 'partial', missing: merge.reason ?? merge.label ?? 'Only the submitted patch is available, not the full landed history.' };
  }
  return { kind: 'ready' };
}

export type RankerNote = { kind: 'used'; text: string } | { kind: 'unavailable'; text: string };

/** Names the ranker that ordered an answer, and says so when the requested reranker was unavailable. */
export function rankerNote(ranker: ChatAnswer['ranker']): RankerNote {
  const used = ranker.used === 'sie' ? 'Reranker' : 'Keyword match';
  if (ranker.status === 'unavailable') {
    return {
      kind: 'unavailable',
      text: `The reranker was unavailable${ranker.reason ? ` (${ranker.reason})` : ''}. Evidence is ordered by keyword match.`,
    };
  }
  return { kind: 'used', text: `Ordered by: ${used}` };
}

export const canSend = (hasRepository: boolean, draft: string, sending: boolean) =>
  hasRepository && !sending && draft.trim().length > 0;
