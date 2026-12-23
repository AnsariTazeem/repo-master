import type { MergeRecord } from '../api.ts';
import { shortHead } from '../explorer-source.ts';

/** A submitted head is not evidence of the revision that landed on the base branch. */
export function RevisionComparison({ before, after, basis }: { before: string; after: string; basis?: MergeRecord['basis'] }) {
  const submitted = basis === 'submitted-patch';
  return <dl className="comparison" aria-label="Pinned comparison">
    <dt>{submitted ? 'Submitted base' : 'Before'}</dt><dd><code>{shortHead(before)}</code></dd>
    <dt>{submitted ? 'Submitted head' : 'Landed'}</dt><dd><code>{shortHead(after)}</code></dd>
  </dl>;
}
