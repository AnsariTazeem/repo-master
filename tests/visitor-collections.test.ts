import { deepStrictEqual, ok, strictEqual } from 'node:assert/strict';
import { test } from 'node:test';
import { createApp } from '../src/server/app.ts';
import { loadConfig } from '../src/server/config/index.ts';
import { createImportService } from '../src/server/jobs/import-service.ts';
import type { Importer } from '../src/server/jobs/importer.ts';
import { createGithubClient } from '../src/server/repositories/github.ts';
import { openStore } from '../src/server/store/store.ts';
import { visitorCookieName } from '../src/server/visitors/index.ts';
import { mockGithubFetch } from './support/mock-github.ts';

const repoRoute = (owner: string, name: string) => ({ name, private: false, default_branch: 'main', owner: { login: owner } });

function setup(context: { after(fn: () => void): void }, { maxPerVisitor = 20, limits }: { maxPerVisitor?: number; limits?: { importPerHour?: number } } = {}) {
  const store = openStore(':memory:', []);
  const { fetch } = mockGithubFetch({
    '/repos/acme/one': repoRoute('acme', 'one'),
    '/repos/acme/two': repoRoute('acme', 'two'),
    '/repos/acme/three': repoRoute('acme', 'three'),
  });
  const importer = { kick() {}, start() {}, stop() {}, idle: async () => {} } as unknown as Importer;
  const imports = createImportService({ store, github: createGithubClient({ fetch }), importer, limits: { maxPerVisitor } });
  const app = createApp({ store, imports, visitors: store, limits });
  context.after(async () => {
    await app.close();
    store.close();
  });

  /** A browser: remembers the visitor cookie it was given. */
  const browser = () => {
    let cookie = '';
    const send = async (method: 'GET' | 'POST' | 'DELETE', url: string, payload?: object) => {
      const response = await app.inject({ method, url, payload, headers: cookie ? { cookie } : {} });
      const set = response.headers['set-cookie'];
      if (typeof set === 'string') cookie = set.split(';')[0];
      return response;
    };
    return {
      send,
      get cookie() {
        return cookie;
      },
      set cookie(value: string) {
        cookie = value;
      },
      add: (name: string) => send('POST', '/api/repositories', { url: `https://github.com/acme/${name}` }),
      list: async () => ((await send('GET', '/api/repositories')).json().repositories as { id: string }[]).map((repository) => repository.id),
    };
  };
  return { app, store, browser };
}


test('a request without a cookie gets a new visitor id in a protected cookie', async (context) => {
  const { app } = setup(context);
  const first = await app.inject('/api/repositories');
  const header = String(first.headers['set-cookie']);
  const [pair, ...attributes] = header.split('; ');
  const [name, value] = pair.split('=');
  strictEqual(name, visitorCookieName);
  strictEqual(Buffer.from(value, 'base64url').length, 16);
  ok(attributes.includes('HttpOnly'));
  ok(attributes.includes('SameSite=Lax'));
  ok(attributes.includes(`Max-Age=${365 * 24 * 60 * 60}`));
  ok(!attributes.includes('Secure'));
  const second = await app.inject('/api/repositories');
  ok(String(second.headers['set-cookie']).split(';')[0] !== pair);
  ok(String((await app.inject({ url: '/api/repositories', headers: { 'x-forwarded-proto': 'https' } })).headers['set-cookie']).includes('; Secure'));
});

test('a cookie-less client never grows the visitor table through listing or health checks', async (context) => {
  const { app, store } = setup(context);
  for (let i = 0; i < 1000; i++) {
    strictEqual((await app.inject('/api/repositories')).statusCode, 200);
    strictEqual((await app.inject('/api/health')).statusCode, 200);
  }
  strictEqual(store.visitorCount(), 0);
});

test('a visitor who adds repositories is stored once', async (context) => {
  const { browser, store } = setup(context);
  const visitor = browser();
  await visitor.list();
  strictEqual((await visitor.add('one')).statusCode, 202);
  strictEqual((await visitor.add('two')).statusCode, 202);
  strictEqual((await visitor.add('one')).statusCode, 202);
  strictEqual(store.visitorCount(), 1);
});

test('a well-formed unknown id keeps its cookie and sees an empty list', async (context) => {
  const { app, store } = setup(context);
  const id = 'A'.repeat(22);
  const response = await app.inject({ url: '/api/repositories', headers: { cookie: `${visitorCookieName}=${id}` } });
  strictEqual(response.headers['set-cookie'], undefined);
  deepStrictEqual(response.json().repositories, []);
  strictEqual(store.visitorCount(), 0);
});

test('a malformed cookie value is replaced', async (context) => {
  const { app } = setup(context);
  for (const value of ['short', `${'A'.repeat(21)}!`, '', 'A'.repeat(200)]) {
    const response = await app.inject({ url: '/api/repositories', headers: { cookie: `${visitorCookieName}=${value}` } });
    const issued = String(response.headers['set-cookie']).split(';')[0].split('=')[1];
    ok(issued && issued !== value && Buffer.from(issued, 'base64url').length === 16, `replaced ${value}`);
  }
});

test('a known cookie is kept and not reissued', async (context) => {
  const { browser } = setup(context);
  const visitor = browser();
  await visitor.list();
  strictEqual((await visitor.send('GET', '/api/repositories')).headers['set-cookie'], undefined);
});

test('two visitors see only their own lists and remove affects only the caller', async (context) => {
  const { browser } = setup(context);
  const [a, b] = [browser(), browser()];
  strictEqual((await a.add('one')).statusCode, 202);
  strictEqual((await b.add('two')).statusCode, 202);
  deepStrictEqual(await a.list(), ['acme/one']);
  deepStrictEqual(await b.list(), ['acme/two']);

  strictEqual((await b.add('one')).statusCode, 202);
  deepStrictEqual((await b.list()).sort(), ['acme/one', 'acme/two']);
  strictEqual((await b.send('DELETE', '/api/repositories/acme/one')).statusCode, 200);
  deepStrictEqual(await a.list(), ['acme/one']);
  deepStrictEqual(await b.list(), ['acme/two']);
  strictEqual((await b.send('DELETE', '/api/repositories/acme/one')).statusCode, 404);
});

test('a repository added by two visitors is imported once', async (context) => {
  const { browser, store } = setup(context);
  await browser().add('one');
  await browser().add('one');
  const first = store.claimJob(Date.now(), 60_000);
  ok(first);
  strictEqual(store.claimJob(Date.now(), 60_000), undefined);
  strictEqual(store.repositories().length, 1);
});

test('repository data is not readable without the repository in the collection', async (context) => {
  const { browser } = setup(context);
  const [a, b] = [browser(), browser()];
  await a.add('one');
  strictEqual((await a.send('GET', '/api/repositories/acme/one/merges')).statusCode, 200);
  for (const [method, url] of [
    ['GET', '/api/repositories/acme/one/merges'],
    ['GET', '/api/repositories/acme/one/tree?revision=0123456789abcdef0123456789abcdef01234567'],
    ['POST', '/api/repositories/acme/one/merges/older'],
  ] as const) {
    const hidden = await b.send(method, url);
    const unknown = await b.send(method, url.replace('acme/one', 'acme/nothing'));
    strictEqual(hidden.statusCode, 404, url);
    deepStrictEqual(hidden.json(), unknown.json());
  }
  const chat = await b.send('POST', '/api/chat', { repository: 'acme/one', question: 'what changed?' });
  strictEqual(chat.statusCode, 404);
});

test('a visitor cannot hold more repositories than the collection limit', async (context) => {
  const { browser } = setup(context, { maxPerVisitor: 2 });
  const visitor = browser();
  strictEqual((await visitor.add('one')).statusCode, 202);
  strictEqual((await visitor.add('two')).statusCode, 202);
  strictEqual((await visitor.add('three')).statusCode, 403);
  strictEqual((await visitor.add('one')).statusCode, 202);
  strictEqual((await browser().add('three')).statusCode, 202);
  deepStrictEqual((await visitor.list()).sort(), ['acme/one', 'acme/two']);
});

test('the collection limit defaults to 20 and is configurable', () => {
  strictEqual(loadConfig({}).imports.maxPerVisitor, 20);
  strictEqual(loadConfig({ REPO_MASTER_COLLECTION_LIMIT: '5' }).imports.maxPerVisitor, 5);
});

test('import limits apply per visitor as well as per address', async (context) => {
  const { browser, app } = setup(context, { limits: { importPerHour: 2 } });
  const a = browser();
  strictEqual((await a.add('one')).statusCode, 202);
  strictEqual((await a.add('two')).statusCode, 202);
  strictEqual((await a.add('three')).statusCode, 429);
  // A visitor who changes cookies is still limited by address.
  const fresh = await app.inject({ method: 'POST', url: '/api/repositories', payload: {} });
  strictEqual(fresh.statusCode, 429);
});

test('a visitor over their own allowance is limited even from a new address', async (context) => {
  const { app } = setup(context, { limits: { importPerHour: 1 } });
  const first = await app.inject({ method: 'POST', url: '/api/repositories', payload: { url: 'https://github.com/acme/one' }, remoteAddress: '10.0.0.1' });
  const cookie = String(first.headers['set-cookie']).split(';')[0];
  strictEqual(first.statusCode, 202);
  const again = await app.inject({ method: 'POST', url: '/api/repositories', payload: { url: 'https://github.com/acme/two' }, headers: { cookie }, remoteAddress: '10.0.0.2' });
  strictEqual(again.statusCode, 429);
});
