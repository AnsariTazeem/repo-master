import { deepStrictEqual, equal, ok, throws } from 'node:assert/strict';
import { test } from 'node:test';
import fastify from 'fastify';
import { createApp } from '../src/server/app.ts';
import { openStore } from '../src/server/store/store.ts';
import { readProcessDiagnostics } from '../src/server/http/index.ts';
import proxy from '../proxy.ts';

const originSecret = 'fixture-origin-proxy';

test('public health GET and HEAD stay constant and never access diagnostic or visitor services', async t => {
  const visitors = openStore(':memory:', []);
  let calls = 0, healthRequests = 0;
  const fail = () => {
    calls++;
    throw new Error('Private diagnostic detail should not be read');
  };
  const app = createApp({
    store: { repositories: fail },
    visitors,
    originSecret,
    github: { status: fail },
    sieUsage: { creditsToday: fail, usageToday: fail },
    sieBudget: { inputTokens: 0, outputTokens: 0 },
    queue: { prioritize: fail, reindexStale: fail, requestEmbedding: fail, health: fail },
    repositoryAccess: {
      store: { savedAddresses: fail, memberIdentity: fail },
      checker: { current: fail, acquire: fail, isCurrent: fail, deadline: fail, remainingMs: fail }
    },
  });
  app.addHook('preHandler', async request => {
    if (request.routeOptions.url === '/api/health') {
      healthRequests++;
      equal(request.visitorId, undefined, 'liveness has no visitor session');
    }
  });
  t.after(async () => {
    await app.close();
    visitors.close();
  });
  const before = visitors.visitorCount();
  for (const method of ['GET', 'HEAD'] as const) {
    for (const url of ['/api/health', '/api/health?details=1&admin=true']) {
      const response = await app.inject({
        method,
        url,
        remoteAddress: '203.0.113.19',
        headers: { 'x-origin-secret': originSecret, cookie: 'fake-private-cookie', 'x-admin': 'true' }
      });
      equal(response.statusCode, 200);
      equal(response.headers['cache-control'], 'private, no-store');
      equal(response.headers['set-cookie'], undefined);
      equal(response.headers['x-repository-scope'], undefined);
      if (method === 'HEAD') equal(response.body, '');
      else deepStrictEqual(response.json(), { status: 'ok' });
      ok(!response.body.includes('Private diagnostic'));
    }
    const local = await app.inject({ method, url: '/api/health', remoteAddress: '127.0.0.1' });
    equal(local.statusCode, 200);
    equal(local.headers['cache-control'], 'private, no-store');
    equal(local.headers['set-cookie'], undefined);
    if (method === 'HEAD') equal(local.body, '');
    else deepStrictEqual(local.json(), { status: 'ok' });
    equal((await app.inject({ method, url: '/api/health', remoteAddress: '203.0.113.19' })).statusCode, 403);
    equal((await app.inject({
      method,
      url: '/api/health',
      remoteAddress: '127.0.0.1',
      headers: { forwarded: 'for=203.0.113.19' }
    })).statusCode, 403);
  }
  equal(healthRequests, 6);
  equal(calls, 0, 'no provider, proof, budget, catalogue or queue access on liveness');
  equal(visitors.visitorCount(), before, 'health creates no collection member');
  equal((await app.inject({ url: '/api/repositories', remoteAddress: '127.0.0.1' })).statusCode, 403);
  for (const url of ['/api/diagnostics', '/api/health/details', '/api/usage']) {
    equal((await app.inject({
      url,
      remoteAddress: '203.0.113.19',
      headers: { 'x-origin-secret': originSecret }
    })).statusCode, 404);
  }
  equal(calls, 0);
  throws(() => readProcessDiagnostics(app), /Private diagnostic detail/);
  equal(calls, 1, 'explicit in-process diagnostic remains available and separate');
});

test('existing proxy forwards status-only GET/HEAD with no health cookie while collection session is unchanged', async t => {
  const store = openStore(':memory:', []);
  const app = createApp({ store, visitors: store, originSecret });
  const oldSecret = process.env.ORIGIN_SECRET, oldOrigin = process.env.BACKEND_ORIGIN;
  process.env.ORIGIN_SECRET = originSecret;
  process.env.BACKEND_ORIGIN = 'https://backend.test';
  t.after(async () => {
    if (oldSecret === undefined) delete process.env.ORIGIN_SECRET;
    else process.env.ORIGIN_SECRET = oldSecret;
    if (oldOrigin === undefined) delete process.env.BACKEND_ORIGIN;
    else process.env.BACKEND_ORIGIN = oldOrigin;
    await app.close();
    store.close();
  });
  let forwarded = 0;
  t.mock.method(globalThis, 'fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input));
    equal(url.origin, 'https://backend.test');
    const headers = new Headers(init?.headers);
    equal(headers.get('x-origin-secret'), originSecret, 'proxy replaces spoofed origin header');
    const method = init?.method === 'HEAD' ? 'HEAD' : 'GET';
    forwarded++;
    const reply = await app.inject({
      method,
      url: url.pathname + url.search,
      headers: Object.fromEntries(headers),
      remoteAddress: '203.0.113.19'
    });
    const responseHeaders = new Headers();
    for (const [key, value] of Object.entries(reply.headers)) {
      if (value === undefined) continue;
      if (Array.isArray(value)) for (const entry of value) responseHeaders.append(key, entry);
      else responseHeaders.set(key, String(value));
    }
    return new Response(method === 'HEAD' ? null : reply.body, { status: reply.statusCode, headers: responseHeaders });
  });
  // The frozen browser health monitor uses credentials:'omit'.
  for (const method of ['GET', 'HEAD'] as const) {
    const response = await proxy(new Request('https://site.example/api/health?details=1', {
      method,
      credentials: 'omit',
      headers: { 'x-origin-secret': 'spoofed', 'x-real-ip': '203.0.113.19' }
    }));
    ok(response);
    equal(response.status, 200);
    equal(response.headers.get('cache-control'), 'private, no-store');
    equal(response.headers.get('set-cookie'), null);
    if (method === 'HEAD') equal(await response.text(), '');
    else deepStrictEqual(await response.json(), { status: 'ok' });
  }
  const collection = await proxy(new Request('https://site.example/api/repositories'));
  ok(collection);
  equal(collection.status, 200);
  deepStrictEqual(await collection.json(), { repositories: [] });
  ok(collection.headers.get('set-cookie')?.includes('repo_master_visitor='));
  equal(store.visitorCount(), 0, 'opening a collection cookie still does not create a stored visitor');
  equal(forwarded, 3);
});

test('in-process diagnostic handle is not accepted for unknown or closed apps', async () => {
  const one = createApp(), two = createApp(), unknown = fastify();
  try {
    throws(() => readProcessDiagnostics(unknown), /unavailable/);
    equal(readProcessDiagnostics(one).status, 'ok');
    await one.close();
    throws(() => readProcessDiagnostics(one), /unavailable/);
    deepStrictEqual((await two.inject('/api/health')).json(), { status: 'ok' });
    equal(readProcessDiagnostics(two).status, 'ok');
  } finally {
    await one.close();
    await two.close();
    await unknown.close();
  }
});
