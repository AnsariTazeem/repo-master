import { deepStrictEqual, rejects, strictEqual } from 'node:assert/strict';
import { test } from 'node:test';
import { addRepository, findMerge, type MergeRecord, type RepositorySummary } from '../src/client/api.ts';
import { cachedView, clearViews, loadView } from '../src/client/merge-views.ts';
import { mergeSelectionStatus } from '../src/client/use-selected-merge.ts';

const repo: RepositorySummary = { id: 'acme/app', owner: 'acme', name: 'app', defaultBranch: 'main', status: 'ready' };
const signal = new AbortController().signal;

test('a direct link sends just the canonical repository and PR number; exact lookup never falls back', async (t) => {
  const requests: Array<[string, RequestInit | undefined]> = [];
  const bodies = [
    Response.json({ repository: repo }),
    Response.json({ merge: { number: 27 } }),
    new Response(null, { status: 404 }),
    Response.json({ merge: { number: 28 } }),
    new Response(null, { status: 503 }),
  ];
  t.mock.method(globalThis, 'fetch', async (url: string, init?: RequestInit) => {
    requests.push([url, init]);
    return bodies.shift()!;
  });
  const url = 'https://github.com/acme/app';
  deepStrictEqual(await addRepository(url, 'irrelevant-branch', 27), repo);
  deepStrictEqual(JSON.parse(requests[0][1]?.body as string), {url, pullNumber: 27});
  strictEqual((await findMerge(repo, 27, signal, { direct: true }))?.number, 27);
  strictEqual(requests[1][0], '/api/repositories/acme/app/merges/27');
  strictEqual(await findMerge(repo, 27, signal, { direct: true }), undefined);
  await rejects(findMerge(repo, 27, signal, { direct: true }), /could not be verified/);
  await rejects(findMerge(repo, 27, signal, { direct: true }), /503/);
  deepStrictEqual(requests.slice(1).map(([path]) => path), Array(4).fill('/api/repositories/acme/app/merges/27'));
});

test('ordinary history selection uses the legacy page route and accepts only the selected PR', async (t) => {
  const requests: string[] = [];
  let merges = [{ number: 27 }];
  t.mock.method(globalThis, 'fetch', async (path: string) => {
    requests.push(path);
    const url = new URL(path, 'http://localhost');
    if (url.pathname !== '/api/repositories/acme/app/merges') return new Response(null, { status: 404 });
    strictEqual(url.searchParams.get('q'), '#27');
    strictEqual(url.searchParams.get('limit'), '1');
    return Response.json({ merges, nextCursor: null, olderAvailable: false });
  });
  strictEqual((await findMerge(repo, 27, signal))?.number, 27);
  merges = [{ number: 28 }];
  strictEqual(await findMerge(repo, 27, signal), undefined);
  strictEqual(requests.length, 2);
});

test('an unavailable prefetch does not poison the cache for a newly imported PR', async (t) => {
  clearViews();
  const waiting = { state: 'unavailable', reason: 'Preparing the comparison.' };
  t.mock.method(globalThis, 'fetch', async () => Response.json(waiting));
  deepStrictEqual(await loadView(repo, 27), waiting);
  strictEqual(cachedView(repo, 27), undefined);
});

test('selected PR preparation, failure and absence have distinct report states', () => {
  const number = 27;
  const record: MergeRecord = { number, url: 'https://github.com/acme/app/pull/27', before: 'a', landed: 'b' };
  deepStrictEqual(mergeSelectionStatus(number, undefined), { number, kind: 'opening' });
  deepStrictEqual(mergeSelectionStatus(number, { state: 'error' }), { number, kind: 'request-failed' });
  deepStrictEqual(mergeSelectionStatus(number, { state: 'ready', value: undefined }), { number, kind: 'not-recorded' });
  deepStrictEqual(mergeSelectionStatus(number, { state: 'ready', value: { ...record, status: 'queued' } }), { number, kind: 'preparing' });
  deepStrictEqual(mergeSelectionStatus(number, { state: 'ready', value: { ...record, status: 'failed', reason: 'Unavailable revision' } }),
    { number, kind: 'unavailable', reason: 'Unavailable revision' });
  strictEqual(mergeSelectionStatus(number, { state: 'ready', value: { ...record, status: 'ready' } }), undefined);
});
