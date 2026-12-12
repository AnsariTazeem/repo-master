import { deepStrictEqual, ok, strictEqual } from 'node:assert/strict';
import { test } from 'node:test';
import { createApp } from '../src/server/app.ts';
import { maxBodyBytes } from '../src/server/http/security.ts';

const app = (context: { after(fn: () => void): void }) => {
  const created = createApp({ catalog: [] });
  context.after(() => created.close());
  return created;
};

test('sends security headers on successful, failed and unknown routes', async (context) => {
  const server = app(context);
  for (const url of ['/api/health', '/api/repositories/none/none/tree', '/missing']) {
    const { headers } = await server.inject({ url });
    const policy = String(headers['content-security-policy']);
    ok(policy.includes("script-src 'self'"), url);
    ok(policy.includes("style-src 'self'"), url);
    ok(policy.includes("frame-ancestors 'none'"), url);
    ok(!policy.includes('unsafe-inline'), url);
    strictEqual(headers['x-content-type-options'], 'nosniff');
    strictEqual(headers['referrer-policy'], 'no-referrer');
  }
});

test('keeps API replies private and restricts a configured backend to its proxy', async (context) => {
  const server = createApp({ catalog: [], originSecret: 'proxy-test' });
  context.after(() => server.close());
  for (const value of [undefined, 'wrong-test', 'proxy-test']) {
    const response = await server.inject({
      url: '/api/health',
      remoteAddress: '203.0.113.7',
      headers: value ? { 'x-origin-secret': value } : {},
    });
    strictEqual(response.statusCode, value === 'proxy-test' ? 200 : 403);
    strictEqual(response.headers['cache-control'], 'private, no-store');
  }
  // A health check run on the server itself needs no secret; anything relayed or any other route still does.
  strictEqual((await server.inject({ url: '/api/health', remoteAddress: '127.0.0.1' })).statusCode, 200);
  strictEqual((await server.inject({ url: '/api/health', remoteAddress: '127.0.0.1', headers: { 'x-real-ip': '203.0.113.7' } })).statusCode, 403);
  strictEqual((await server.inject({ url: '/api/repositories', remoteAddress: '127.0.0.1' })).statusCode, 403);
  const publicPage = await server.inject({ url: '/' });
  strictEqual(publicPage.statusCode, 404);
  strictEqual(publicPage.headers['cache-control'], undefined);
});

test('rejects an oversized request body with 413', async (context) => {
  const response = await app(context).inject({
    method: 'POST',
    url: '/api/chat',
    headers: { 'content-type': 'application/json' },
    payload: JSON.stringify({ repository: 'acme/app', question: 'x'.repeat(maxBodyBytes) }),
  });
  strictEqual(response.statusCode, 413);
  ok(String(response.json().error).includes('at most'));
});

test('reports malformed JSON as a plain error', async (context) => {
  const response = await app(context).inject({ method: 'POST', url: '/api/chat', headers: { 'content-type': 'application/json' }, payload: '{nope' });
  strictEqual(response.statusCode, 400);
  deepStrictEqual(Object.keys(response.json()), ['error']);
});

test('validates the fields of chat and retrieve requests', async (context) => {
  const server = app(context);
  const post = (url: string, payload: unknown) => server.inject({ method: 'POST', url, payload: payload as object });
  strictEqual((await post('/api/chat', { repository: 'acme/app', question: 'q'.repeat(2000) })).statusCode, 400);
  strictEqual((await post('/api/chat', { repository: 'acme/app', question: 'hi', merge: 'x' })).statusCode, 400);
  strictEqual((await post('/api/chat', { repository: 'acme/app', question: 'hi', revision: '--upload-pack=x' })).statusCode, 400);
  strictEqual((await post('/api/chat', { repository: `${'a'.repeat(200)}/app`, question: 'hi' })).statusCode, 400);
  strictEqual((await post('/api/retrieve', { repository: 'acme/app', revision: '-x', question: 'hi' })).statusCode, 400);
  strictEqual((await post('/api/retrieve', { repository: 'acme/app', question: 'hi', merge: 1.5 })).statusCode, 400);
});
