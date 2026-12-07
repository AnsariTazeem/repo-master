import { deepStrictEqual, ok, strictEqual } from 'node:assert/strict';
import { afterEach, beforeEach, test } from 'node:test';
import { rerankWithSie } from '../src/server/retrieval/sie.ts';

const secret = 'test-secret-value';
const candidates = [
  { id: 'a', text: 'alpha' },
  { id: 'b', text: 'beta' },
  { id: 'c', text: 'gamma' },
];
const saved = { key: process.env.SIE_API_KEY, model: process.env.SIE_RERANK_MODEL, url: process.env.SIE_BASE_URL };
beforeEach(() => {
  process.env.SIE_API_KEY = secret;
  delete process.env.SIE_RERANK_MODEL;
  delete process.env.SIE_BASE_URL;
});
afterEach(() => {
  for (const [name, value] of [['SIE_API_KEY', saved.key], ['SIE_RERANK_MODEL', saved.model], ['SIE_BASE_URL', saved.url]] as const) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
});

const reply = (body: unknown, init: ResponseInit = {}) => new Response(JSON.stringify(body), { status: 200, ...init });
const scores = (...rows: Array<[string, number]>) => ({ scores: rows.map(([item_id, score], rank) => ({ item_id, score, rank })) });
const noSleep = async () => {};

test('sends the question and candidates to the score route with the key header', async () => {
  const calls: Array<{ url: string; init: RequestInit }> = [];
  const result = await rerankWithSie({
    question: 'which one?',
    candidates,
    fetch: async (url, init) => {
      calls.push({ url: String(url), init: init as RequestInit });
      return reply(scores(['c', 0.9], ['a', 0.5], ['b', 0.1]));
    },
  });
  deepStrictEqual(result.status === 'ok' && result.ids, ['c', 'a', 'b']);
  strictEqual(calls.length, 1);
  strictEqual(calls[0].url, 'https://api.superlinked.com/v1/score/Qwen%2FQwen3-Reranker-0.6B');
  strictEqual(calls[0].init.method, 'POST');
  strictEqual((calls[0].init.headers as Record<string, string>).Authorization, `Bearer ${secret}`);
  const body = JSON.parse(String(calls[0].init.body));
  deepStrictEqual(body.query, { id: 'question', text: 'which one?' });
  deepStrictEqual(body.items, candidates);
  ok(!String(calls[0].init.body).includes(secret));
});

test('uses a configured model and appends candidates the reply left out', async () => {
  process.env.SIE_RERANK_MODEL = 'Qwen/Qwen3-Reranker-4B';
  let url = '';
  const result = await rerankWithSie({
    question: 'q',
    candidates,
    fetch: async (target) => {
      url = String(target);
      return reply(scores(['b', 2]));
    },
  });
  ok(url.endsWith('/v1/score/Qwen%2FQwen3-Reranker-4B'));
  deepStrictEqual(result.status === 'ok' && result.ids, ['b', 'a', 'c']);
});

test('rejects unknown, duplicate and non-finite results', async () => {
  const bad = [
    scores(['zzz', 1]),
    scores(['a', 1], ['a', 0.5]),
    { scores: [{ item_id: 'a', score: null }] },
    { scores: [{ item_id: 'a', score: 'high' }] },
    { scores: [] },
    {},
  ];
  for (const body of bad) {
    const result = await rerankWithSie({ question: 'q', candidates, fetch: async () => reply(body) });
    deepStrictEqual(result, { status: 'unavailable', reason: 'SIE returned an invalid ranking' });
  }
});

test('retries a 429 after Retry-After and then succeeds', async () => {
  let calls = 0;
  const delays: number[] = [];
  const result = await rerankWithSie({
    question: 'q',
    candidates,
    sleep: async (ms) => void delays.push(ms),
    fetch: async () => (++calls === 1 ? new Response('slow down', { status: 429, headers: { 'Retry-After': '2' } }) : reply(scores(['a', 1]))),
  });
  strictEqual(result.status, 'ok');
  strictEqual(calls, 2);
  deepStrictEqual(delays, [2000]);
});

test('gives up after the retry limit and reports the status', async () => {
  let calls = 0;
  const result = await rerankWithSie({
    question: 'q',
    candidates,
    maxRetries: 1,
    sleep: noSleep,
    fetch: async () => (calls++, new Response('', { status: 503, headers: { 'Retry-After': '1' } })),
  });
  strictEqual(calls, 2);
  deepStrictEqual(result, { status: 'unavailable', reason: 'SIE responded with status 503' });
});

test('does not retry other failures', async () => {
  let calls = 0;
  const result = await rerankWithSie({ question: 'q', candidates, fetch: async () => (calls++, new Response('', { status: 401 })) });
  strictEqual(calls, 1);
  deepStrictEqual(result, { status: 'unavailable', reason: 'SIE responded with status 401' });
});

test('bounds the whole call with a timeout', async () => {
  const result = await rerankWithSie({
    question: 'q',
    candidates,
    timeoutMs: 30,
    fetch: (_url, init) =>
      new Promise((_resolve, reject) => (init as RequestInit).signal!.addEventListener('abort', () => reject((init as RequestInit).signal!.reason))),
  });
  deepStrictEqual(result, { status: 'unavailable', reason: 'SIE request timed out' });
});

test('stops retrying when the wait would pass the deadline', async () => {
  const result = await rerankWithSie({
    question: 'q',
    candidates,
    timeoutMs: 500,
    sleep: noSleep,
    fetch: async () => new Response('', { status: 429, headers: { 'Retry-After': '60' } }),
  });
  deepStrictEqual(result, { status: 'unavailable', reason: 'SIE responded with status 429' });
});

test('reports an unavailable ranker without a key or with too many candidates', async () => {
  delete process.env.SIE_API_KEY;
  let called = false;
  const fetchSpy = async () => ((called = true), reply(scores(['a', 1])));
  deepStrictEqual(await rerankWithSie({ question: 'q', candidates, fetch: fetchSpy }), { status: 'unavailable', reason: 'SIE_API_KEY is not set' });
  process.env.SIE_API_KEY = secret;
  const many = Array.from({ length: 9 }, (_, index) => ({ id: String(index), text: 'x' }));
  strictEqual((await rerankWithSie({ question: 'q', candidates: many, fetch: fetchSpy })).status, 'unavailable');
  strictEqual(called, false);
});

test('never exposes the key in results or logs', async () => {
  const logged: string[] = [];
  const originals = [console.log, console.error, console.warn, console.info];
  console.log = console.error = console.warn = console.info = (...args: unknown[]) => void logged.push(args.join(' '));
  const results = [];
  try {
    results.push(await rerankWithSie({ question: 'q', candidates, fetch: async () => { throw new Error(`failed with ${secret}`); } }));
    results.push(await rerankWithSie({ question: 'q', candidates, fetch: async () => new Response(`bad ${secret}`, { status: 500 }) }));
    results.push(await rerankWithSie({ question: 'q', candidates, fetch: async () => new Response(secret, { status: 200 }) }));
    results.push(await rerankWithSie({ question: 'q', candidates, fetch: async () => reply(scores(['a', 1])) }));
  } finally {
    [console.log, console.error, console.warn, console.info] = originals;
  }
  ok(!JSON.stringify(results).includes(secret));
  strictEqual(logged.length, 0);
});
