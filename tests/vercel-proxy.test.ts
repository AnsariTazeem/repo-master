import assert from 'node:assert/strict';
import { afterEach, beforeEach, test } from 'node:test';
import proxy from '../proxy.ts';

const BACKEND_ORIGIN = 'https://backend.test';

const realFetch = globalThis.fetch;
const realSecret = process.env.ORIGIN_SECRET;
const realOrigin = process.env.BACKEND_ORIGIN;
let calls: Array<{ url: string; init: any }> = [];
let reply: () => Response | Promise<Response>;

beforeEach(() => {
  calls = [];
  process.env.ORIGIN_SECRET = 'test-value';
  process.env.BACKEND_ORIGIN = BACKEND_ORIGIN;
  reply = () => new Response('{"ok":true}', { status: 201, headers: { 'content-type': 'application/json' } });
  globalThis.fetch = (async (url: any, init: any) => {
    calls.push({ url: String(url), init });
    return reply();
  }) as typeof fetch;
});

afterEach(() => {
  globalThis.fetch = realFetch;
  if (realSecret === undefined) delete process.env.ORIGIN_SECRET;
  else process.env.ORIGIN_SECRET = realSecret;
  if (realOrigin === undefined) delete process.env.BACKEND_ORIGIN;
  else process.env.BACKEND_ORIGIN = realOrigin;
});

test('forwards /api requests with the same path and query', async () => {
  await proxy(new Request('https://site.example/api/health?a=1&b=2'));
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, `${BACKEND_ORIGIN}/api/health?a=1&b=2`);
});

test('sets the origin secret and drops host and hop-by-hop headers', async () => {
  await proxy(
    new Request('https://site.example/api/health', {
      headers: { host: 'site.example', connection: 'close', 'keep-alive': 'timeout=5', 'x-other': 'kept', 'x-origin-secret': 'spoofed' },
    }),
  );
  const headers: Headers = calls[0].init.headers;
  assert.equal(headers.get('x-origin-secret'), 'test-value');
  assert.equal(headers.get('host'), null);
  assert.equal(headers.get('connection'), null);
  assert.equal(headers.get('keep-alive'), null);
  assert.equal(headers.get('x-other'), 'kept');
});

test('x-real-ip comes from x-real-ip, else the first x-forwarded-for value', async () => {
  await proxy(new Request('https://site.example/api/a', { headers: { 'x-real-ip': '1.1.1.1', 'x-forwarded-for': '2.2.2.2' } }));
  assert.equal(calls[0].init.headers.get('x-real-ip'), '1.1.1.1');
  await proxy(new Request('https://site.example/api/a', { headers: { 'x-forwarded-for': '2.2.2.2, 3.3.3.3' } }));
  assert.equal(calls[1].init.headers.get('x-real-ip'), '2.2.2.2');
});

test('forwards POST bodies and returns the backend status and body', async () => {
  const response = (await proxy(
    new Request('https://site.example/api/chat', { method: 'POST', body: '{"q":1}', headers: { 'content-type': 'application/json' } }),
  )) as Response;
  const init = calls[0].init;
  assert.equal(init.method, 'POST');
  assert.equal(init.duplex, 'half');
  assert.equal(await new Response(init.body).text(), '{"q":1}');
  assert.equal(response.status, 201);
  assert.equal(await response.text(), '{"ok":true}');
});

test('GET requests carry no body', async () => {
  await proxy(new Request('https://site.example/api/health'));
  assert.equal(calls[0].init.body, undefined);
});

test('missing ORIGIN_SECRET returns 503 without calling fetch', async () => {
  delete process.env.ORIGIN_SECRET;
  const response = (await proxy(new Request('https://site.example/api/health'))) as Response;
  assert.equal(response.status, 503);
  assert.ok(JSON.parse(await response.text()).error);
  assert.equal(calls.length, 0);
});

test('fetch failure returns 502', async () => {
  reply = () => {
    throw new Error('down');
  };
  const response = (await proxy(new Request('https://site.example/api/health'))) as Response;
  assert.equal(response.status, 502);
  assert.ok(JSON.parse(await response.text()).error);
});

test('non-api paths continue without fetching', async () => {
  for (const path of ['/', '/assets/app.js', '/apix']) {
    const response = (await proxy(new Request(`https://site.example${path}`))) as Response;
    assert.equal(response.headers.get('x-middleware-next'), '1');
  }
  assert.equal(calls.length, 0);
});

test('missing or invalid BACKEND_ORIGIN returns 503 without calling fetch', async () => {
  const bad = [undefined, '', 'backend.test', 'ftp://backend.test', 'https://backend.test/', 'https://backend.test/base', 'https://backend.test?x=1'];
  for (const value of bad) {
    if (value === undefined) delete process.env.BACKEND_ORIGIN;
    else process.env.BACKEND_ORIGIN = value;
    const response = (await proxy(new Request('https://site.example/api/health'))) as Response;
    assert.equal(response.status, 503, String(value));
    assert.ok(JSON.parse(await response.text()).error);
  }
  assert.equal(calls.length, 0);
});

test('accepts an http origin', async () => {
  process.env.BACKEND_ORIGIN = 'http://backend.test:8080';
  await proxy(new Request('https://site.example/api/health'));
  assert.equal(calls[0].url, 'http://backend.test:8080/api/health');
});

test('requests identity encoding for all routes', async () => {
  await proxy(new Request('https://site.example/api/chat', { headers: { 'accept-encoding': 'gzip, br' } }));
  assert.equal(calls[0].init.headers.get('accept-encoding'), 'identity');
  await proxy(new Request('https://site.example/api/repositories', { headers: { 'accept-encoding': 'gzip, br' } }));
  assert.equal(calls[1].init.headers.get('accept-encoding'), 'identity');
  await proxy(new Request('https://site.example/api/health'));
  assert.equal(calls[2].init.headers.get('accept-encoding'), 'identity');
});

test('removes length and hop-by-hop headers from the response; content-encoding stripped for non-pinned', async () => {
  reply = () =>
    new Response('{"ok":true}', {
      status: 200,
      headers: {
        'content-type': 'application/json',
        'content-encoding': 'gzip',
        'content-length': '99',
        connection: 'keep-alive',
        'keep-alive': 'timeout=5',
        'transfer-encoding': 'chunked',
        upgrade: 'h2c',
        'x-kept': 'yes',
      },
    });
  const response = (await proxy(new Request('https://site.example/api/health'))) as Response;
  for (const name of ['content-length', 'connection', 'keep-alive', 'transfer-encoding', 'upgrade']) {
    assert.equal(response.headers.get(name), null, name);
  }
  // For non-pinned responses content-encoding is stripped.
  assert.equal(response.headers.get('content-encoding'), null);
  assert.equal(response.headers.get('x-kept'), 'yes');
  assert.equal(await response.text(), '{"ok":true}');
});

test('bounds the forwarded call and returns 504 on timeout', async () => {
  await proxy(new Request('https://site.example/api/health'));
  assert.ok(calls[0].init.signal instanceof AbortSignal);
  reply = () => {
    throw new DOMException('The operation timed out', 'TimeoutError');
  };
  const response = (await proxy(new Request('https://site.example/api/health'))) as Response;
  assert.equal(response.status, 504);
  assert.ok(JSON.parse(await response.text()).error);
});

test('passes the visitor cookie to the backend and the new cookie back to the browser', async () => {
  reply = () =>
    new Response('{}', { headers: {
      'cache-control': 'public, max-age=60',
      'set-cookie': 'repo_master_visitor=abc; Max-Age=31536000; Path=/; HttpOnly; Secure; SameSite=Lax',
    } });
  const response = await proxy(new Request('https://site.example/api/repositories', { headers: { cookie: 'repo_master_visitor=abc' } }));
  assert.equal(new Headers(calls[0].init.headers).get('cookie'), 'repo_master_visitor=abc');
  assert.match(response!.headers.get('set-cookie') ?? '', /^repo_master_visitor=abc;.*HttpOnly.*SameSite=Lax/);
  assert.equal(response!.headers.get('cache-control'), 'private, no-store');
});

test('a pinned merge view revalidates privately with the upstream etag', async () => {
  reply = () =>
    new Response('{"view":1}', {
      status: 200,
      headers: {
        'cache-control': 'private, max-age=31536000, immutable',
        etag: '"abc123"',
        'content-type': 'application/json',
      },
    });
  const response = (await proxy(new Request('https://site.example/api/repositories/acme/app/merges/7/view'))) as Response;
  assert.equal(response.headers.get('cache-control'), 'private, no-cache');
  assert.equal(response.headers.get('etag'), '"abc123"');
});

test('immutable upstream views revalidate before they are reused', async () => {
  reply = () =>
    new Response('{"view":1}', {
      status: 200,
      headers: { 'cache-control': 'private, max-age=0, immutable', etag: '"xyz"' },
    });
  const response = (await proxy(new Request('https://site.example/api/repositories/acme/app/merges/7/view'))) as Response;
  assert.equal(response.headers.get('cache-control'), 'private, no-cache');
});

test('public cache-control is never passed through', async () => {
  reply = () =>
    new Response('{}', { status: 200, headers: { 'cache-control': 'public, max-age=3600' } });
  const response = (await proxy(new Request('https://site.example/api/health'))) as Response;
  assert.equal(response.headers.get('cache-control'), 'private, no-store');
});

test('a 304 from the upstream passes through with its etag', async () => {
  reply = () => new Response(null, { status: 304, headers: { etag: '"abc123"', 'cache-control': 'private, no-cache' } });
  const response = (await proxy(
    new Request('https://site.example/api/repositories/acme/app/merges/7/view', { headers: { 'if-none-match': '"abc123"' } }),
  )) as Response;
  assert.equal(response.status, 304);
  assert.equal(response.headers.get('etag'), '"abc123"');
  assert.equal(response.headers.get('vary'), 'cookie');
  assert.equal(response.headers.get('cache-control'), 'private, no-cache');
  assert.equal(await response.text(), '');
});

test('a decoded upstream response loses its stale encoding and etag', async () => {
  reply = () =>
    new Response('{"view":1}', {
      status: 200,
      headers: {
        'cache-control': 'private, max-age=31536000, immutable',
        'content-encoding': 'gzip',
        vary: 'accept-encoding',
        etag: '"gz123"',
      },
    });
  const response = (await proxy(
    new Request('https://site.example/api/repositories/acme/app/merges/7/view', { headers: { 'accept-encoding': 'gzip' } }),
  )) as Response;
  assert.equal(response.headers.get('content-encoding'), null);
  assert.equal(response.headers.get('etag'), null);
  assert.equal(response.headers.get('cache-control'), 'private, no-store');
  assert.deepEqual(await response.json(), { view: 1 });
});

test('if-none-match is forwarded to the backend', async () => {
  await proxy(
    new Request('https://site.example/api/repositories/acme/app/merges/7/view', { headers: { 'if-none-match': '"abc123"' } }),
  );
  assert.equal(calls[0].init.headers.get('if-none-match'), '"abc123"');
});
