import { deepStrictEqual, strictEqual } from 'node:assert/strict';
import { afterEach, beforeEach, test } from 'node:test';
import { rank } from '../src/server/retrieval/rank.ts';

const items = [
  { id: 'a', text: 'render the sidebar' },
  { id: 'b', text: 'retry the upload after a failure' },
  { id: 'c', text: 'upload file' },
];
const describe = (item: { text: string }) => item.text;
const saved = process.env.SIE_API_KEY;
beforeEach(() => delete process.env.SIE_API_KEY);
afterEach(() => {
  if (saved === undefined) delete process.env.SIE_API_KEY;
  else process.env.SIE_API_KEY = saved;
});

test('the keyword baseline orders items when no first stage is given', async () => {
  const ranked = await rank(items, 'upload retry', { describe });
  deepStrictEqual(ranked.items.map((item) => item.id), ['b', 'c', 'a']);
  deepStrictEqual(ranked.ranker, { requested: 'auto', used: 'baseline', status: 'ok' });
});

test('a custom first stage replaces the baseline order and survives a reranker failure', async () => {
  process.env.SIE_API_KEY = 'test-key';
  const ranked = await rank(items, 'upload retry', {
    ranker: 'sie',
    describe,
    order: (list) => [...list].reverse(),
    rerank: { fetch: async () => new Response('', { status: 500 }), sleep: async () => undefined },
  });
  deepStrictEqual(ranked.items.map((item) => item.id), ['c', 'b', 'a']);
  strictEqual(ranked.ranker.status, 'unavailable');
  strictEqual(ranked.ranker.used, 'baseline');
});

test('the reranker reorders the head of the first-stage order', async () => {
  process.env.SIE_API_KEY = 'test-key';
  const ranked = await rank(items, 'upload retry', {
    ranker: 'sie',
    describe,
    rerank: {
      fetch: async (_url, init) => {
        const sent = JSON.parse(String((init as RequestInit).body)) as { items: Array<{ id: string }> };
        const ids = sent.items.map((item) => item.id).reverse();
        return new Response(JSON.stringify({ scores: ids.map((item_id, index) => ({ item_id, score: 10 - index, rank: index })) }), { status: 200 });
      },
    },
  });
  deepStrictEqual(ranked.items.map((item) => item.id), ['a', 'c', 'b']);
  strictEqual(ranked.ranker.used, 'sie');
});
