import { deepStrictEqual, strictEqual } from 'node:assert/strict';
import { test } from 'node:test';
import {
  canSend,
  coverageBullets,
  formatResetTime,
  importView,
  mergeProgress,
  mergeView,
  rankerNote,
  rateLimitReset,
  waitingForGithub,
} from '../src/client/state-view.ts';

test('shows the import stage while queued or importing', () => {
  deepStrictEqual(importView({ status: 'queued' }), { kind: 'pending', stage: 'Waiting to start' });
  deepStrictEqual(importView({ status: 'queued', queuePosition: 1 }), { kind: 'pending', stage: 'Waiting to start' });
  deepStrictEqual(importView({ status: 'queued', queuePosition: 4 }), { kind: 'pending', stage: 'Waiting to start, number 4 in the queue' });
  deepStrictEqual(importView({ status: 'importing' }), { kind: 'pending', stage: 'Reading merged pull requests' });
});

test('shows the failure reason, with a default when none is recorded', () => {
  deepStrictEqual(importView({ status: 'failed', failureReason: 'Repository not found.' }), { kind: 'failed', reason: 'Repository not found.' });
  deepStrictEqual(importView({ status: 'failed' }), { kind: 'failed', reason: 'The import failed.' });
});

test('shows the reset time for a rate-limited import', () => {
  const reason = 'The GitHub API rate limit was reached. Retrying after 2026-12-08T12:30:00.000Z.';
  deepStrictEqual(importView({ status: 'queued', failureReason: reason }), {
    kind: 'rate-limited',
    reason,
    resetAt: '2026-12-08T12:30:00.000Z',
  });
  strictEqual(rateLimitReset('no time here'), undefined);
  strictEqual(rateLimitReset(undefined), undefined);
});

test('keeps a partial import usable and carries its note', () => {
  deepStrictEqual(importView({ status: 'partial', failureReason: 'Some PRs were skipped.' }), { kind: 'ready', note: 'Some PRs were skipped.' });
  deepStrictEqual(importView({ status: 'ready' }), { kind: 'ready' });
});

test('formats a reset time in UTC', () => {
  strictEqual(formatResetTime('2026-12-08T09:05:00.000Z'), '09:05 UTC on 8 Dec');
  strictEqual(formatResetTime('nonsense'), undefined);
});

test('counts merges that finished importing', () => {
  deepStrictEqual(mergeProgress([]), { done: 0, total: 0, percent: 0, complete: true });
  deepStrictEqual(mergeProgress([{ status: 'ready' }, {}, { status: 'importing' }, { status: 'queued' }]), {
    done: 2,
    total: 4,
    percent: 50,
    complete: false,
  });
});

test('classifies a merge as indexing, unavailable, partial or ready', () => {
  strictEqual(mergeView({ status: 'queued' }).kind, 'indexing');
  strictEqual(mergeView({ status: 'importing' }).kind, 'indexing');
  deepStrictEqual(mergeView({ status: 'failed', reason: 'Commits missing.' }), { kind: 'unavailable', reason: 'Commits missing.' });
  deepStrictEqual(mergeView({ status: 'partial', label: 'Submitted patch only.' }), { kind: 'partial', missing: 'Submitted patch only.' });
  strictEqual(mergeView({ status: 'partial' }).kind, 'partial');
  deepStrictEqual(mergeView({}), { kind: 'ready' });
});

test('names the ranker used and notes an unavailable reranker', () => {
  const base = { requested: 'auto', used: 'baseline', status: 'ok' } as const;
  deepStrictEqual(rankerNote(base), { kind: 'used', text: 'Ordered by: Keyword match' });
  deepStrictEqual(rankerNote({ ...base, used: 'sie' }), { kind: 'used', text: 'Ordered by: Reranker' });
  const unavailable = rankerNote({ requested: 'sie', used: 'baseline', status: 'unavailable', reason: 'timed out' });
  strictEqual(unavailable.kind, 'unavailable');
  strictEqual(unavailable.text, 'The reranker was unavailable (timed out). Evidence is ordered by keyword match.');
});

test('allows sending only with a repository, text and no send in flight', () => {
  strictEqual(canSend(true, ' hi ', false), true);
  strictEqual(canSend(true, '   ', false), false);
  strictEqual(canSend(true, 'hi', true), false);
  strictEqual(canSend(false, 'hi', false), false);
});

test('coverage bullets group unsupported languages once and never join sentences with a stray semicolon', () => {
  const limits = [
    { kind: 'unindexed-language', language: 'Rust', detail: 'Symbol traversal is unavailable for Rust; these changes stay file-level.' },
    { kind: 'out-of-scope', detail: 'Changed files outside the indexed scope stay file-level.' },
    { kind: 'unindexed-language', language: 'Markdown', detail: 'Symbol traversal is unavailable for Markdown; these changes stay file-level.' },
    { kind: 'unindexed-language', language: 'Rust', detail: 'Symbol traversal is unavailable for Rust; these changes stay file-level.' },
    { kind: 'out-of-scope', detail: 'Changed files outside the indexed scope stay file-level.' },
  ];
  const bullets = coverageBullets(limits);
  deepStrictEqual(bullets, [
    'Symbol traversal is unavailable for Rust and Markdown; these changes stay file-level.',
    'Changed files outside the indexed scope stay file-level.',
  ]);
  strictEqual(bullets.join(' ').includes('.;'), false);
  strictEqual(coverageBullets(limits.filter((limit) => limit.language)).length, 1);
  deepStrictEqual(coverageBullets([{ kind: 'unindexed-language', language: 'Go', detail: 'x' }, { kind: 'unindexed-language', language: 'Rust', detail: 'x' }, { kind: 'unindexed-language', language: 'Zig', detail: 'x' }]), [
    'Symbol traversal is unavailable for Go, Rust and Zig; these changes stay file-level.',
  ]);
  deepStrictEqual(coverageBullets([{ kind: 'unindexed-language', language: 'Unrecognized files', detail: 'Symbol traversal is unavailable for files without a recognized language; these changes stay file-level.' }]), [
    'Symbol traversal is unavailable for files without a recognized language; these changes stay file-level.',
  ]);
});

test('says when a rate-limited import is waiting for GitHub', () => {
  const reason = 'The GitHub API rate limit was reached. Retrying after 2026-12-08T12:30:00.000Z.';
  strictEqual(waitingForGithub(reason), 'Waiting for GitHub until 12:30 UTC');
  strictEqual(waitingForGithub('The GitHub API rate limit was reached.'), 'Waiting for GitHub to reset its limit');
  strictEqual(waitingForGithub('Some commits could not be fetched.'), undefined);
  strictEqual(waitingForGithub(undefined), undefined);
});

test('a browsable repository reports how many merges have loaded', () => {
  deepStrictEqual(importView({ status: 'browsable' }), { kind: 'pending', stage: 'Loading merges' });
  deepStrictEqual(importView({ status: 'browsable', mergeProgress: { done: 3, total: 30 } }), { kind: 'pending', stage: 'Loading merges (3 of 30)' });
});
