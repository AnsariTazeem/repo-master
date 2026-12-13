import { deepStrictEqual, strictEqual } from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
import { test } from 'node:test';
import { createMemoryViewCache, createViewService } from '../src/server/views/index.ts';
import type { MergeRecord, RepositoryRecord } from '../src/server/repositories/index.ts';

const merge: MergeRecord = { number: 7, url: 'https://example.test/7', before: 'b'.repeat(40), landed: 'c'.repeat(40) };
const repository: RepositoryRecord = { owner: 'acme', name: 'app', defaultBranch: 'main', merges: [merge] };
const parts = (merge: MergeRecord) => ({
  files: { repository: 'acme/app', merge: merge.number, comparison: { before: merge.before, landed: merge.landed }, state: 'available' as const, files: [] },
  overview: { state: 'available' as const },
  impact: { state: 'available' as const },
});

function service(reads: { count: number }, awaitingIndex: () => object | undefined = () => undefined) {
  return createViewService({
    cache: createMemoryViewCache(),
    awaitingIndex,
    compute: async (_repository, record) => {
      reads.count += 1;
      await delay(20);
      return parts(record);
    },
  });
}

test('concurrent misses for one merge compute once and later opens read the cache', async () => {
  const reads = { count: 0 };
  const views = service(reads);
  const results = await Promise.all([views.view(repository, merge), views.view(repository, merge), views.view(repository, merge)]);
  strictEqual(reads.count, 1);
  deepStrictEqual(results.map((result) => result.source).sort(), ['computed', 'shared', 'shared']);
  strictEqual((await views.view(repository, merge)).source, 'cache');
  strictEqual(reads.count, 1);
  const { hits, misses } = views.stats();
  deepStrictEqual({ hits, misses }, { hits: 3, misses: 1 });
});

test('a merge that is still being indexed is not cached', async () => {
  const reads = { count: 0 };
  let indexing = true;
  const views = service(reads, () => (indexing ? { state: 'indexing' } : undefined));
  const first = await views.view(repository, merge);
  strictEqual(first.pinned, false);
  strictEqual(first.view.summary.state, 'pending');
  indexing = false;
  strictEqual((await views.view(repository, merge)).source, 'computed');
  strictEqual((await views.view(repository, merge)).source, 'cache');
});
