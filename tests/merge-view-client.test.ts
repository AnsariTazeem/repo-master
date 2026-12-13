import { deepStrictEqual, strictEqual } from 'node:assert/strict';
import { afterEach, test } from 'node:test';
import { cachedView, clearViews, isFinished, loadView, prefetchView } from '../src/client/merge-views.ts';

const repository = { id: 'acme/app', owner: 'acme', name: 'app' };
const original = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = original;
  clearViews();
});

const view = (summary: string) => ({ state: 'available', overview: { state: 'available' }, impact: { state: 'available' }, summary: { state: summary } });
function stub(answers: string[]) {
  const urls: string[] = [];
  globalThis.fetch = (async (input: string) => {
    urls.push(String(input));
    await new Promise((resolve) => setTimeout(resolve, 10));
    return new Response(JSON.stringify(view(answers.shift() ?? 'ready')), { status: 200 });
  }) as typeof fetch;
  return urls;
}

test('requests share one fetch per merge and a finished view is remembered', async () => {
  const urls = stub(['ready']);
  const [a, b] = await Promise.all([loadView(repository, 7), loadView(repository, 7)]);
  strictEqual(a, b);
  await loadView(repository, 7);
  deepStrictEqual(urls, ['/api/repositories/acme/app/merges/7/view']);
  strictEqual(cachedView(repository, 7), a);
});

test('a view with a pending summary is asked for again', async () => {
  const urls = stub(['pending', 'ready']);
  strictEqual(isFinished(await loadView(repository, 7)), false);
  strictEqual(cachedView(repository, 7), undefined);
  strictEqual(isFinished(await loadView(repository, 7)), true);
  strictEqual(urls.length, 2);
});

test('hover prefetch keeps one request in flight and skips merges already remembered', async () => {
  const urls = stub(['ready', 'ready']);
  prefetchView(repository, 1);
  prefetchView(repository, 2);
  prefetchView(repository, 1);
  await new Promise((resolve) => setTimeout(resolve, 40));
  deepStrictEqual(urls, ['/api/repositories/acme/app/merges/1/view']);
  prefetchView(repository, 1);
  prefetchView(repository, 2);
  await new Promise((resolve) => setTimeout(resolve, 40));
  deepStrictEqual(urls, ['/api/repositories/acme/app/merges/1/view', '/api/repositories/acme/app/merges/2/view']);
});
