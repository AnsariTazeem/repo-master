import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createGithubClient, createPublicGithubClient, GithubError } from '../src/server/repositories/github.ts';
import type { RateBudget } from '../src/server/repositories/rate-budget.ts';
import { createRepositoryProofChecker, type VisibilityBinding } from '../src/server/jobs/repository-visibility.ts';

const fixture = { id: 294, private: false, visibility: 'public', owner: { login: 'acme' }, name: 'widgets', default_branch: 'main' };
const encoder = new TextEncoder();
function deferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((a, b) => { resolve = a; reject = b; });
  return { promise, resolve, reject };
}
function budgetSpy() {
  let active = 0;
  const events: string[] = [];
  const budget: RateBudget = {
    acquire() { active++; events.push('acquire'); return undefined; },
    record() { events.push('record'); },
    release() { assert.ok(active > 0); active--; events.push('release'); },
    status() { return { remaining: null, resetAt: null }; },
  };
  return { budget, events, active: () => active };
}
async function until(condition: () => boolean) {
  for (let i = 0; i < 25 && !condition(); i++) await new Promise<void>(resolve => setImmediate(resolve));
  assert.ok(condition(), 'controlled operation did not reach the expected suspension');
}
function outcome<T>(work: Promise<T>) {
  let finished = false;
  const result = work.then(value => { finished = true; return { value }; },
    error => { finished = true; return { error: error as unknown }; });
  return { result, finished: () => finished };
}
function githubError(result: { value?: unknown; error?: unknown }, status: number, retryable?: boolean) {
  assert.ok(result.error instanceof GithubError);
  assert.equal(result.error.status, status);
  if (retryable !== undefined) assert.equal(result.error.retryable, retryable);
  return result.error;
}

test('public reservation lasts through actual successful JSON body settlement', async () => {
  const b = budgetSpy();
  let body!: ReadableStreamDefaultController<Uint8Array>;
  const stream = new ReadableStream<Uint8Array>({ start(c) { body = c; } });
  let fetchCalls = 0;
  const client = createPublicGithubClient({ budget: b.budget, fetch: async (_input, init) => {
    fetchCalls++;
    assert.equal(init?.redirect, 'manual');
    assert.equal(init?.cache, 'no-store');
    assert.equal(init?.credentials, 'omit');
    const headers = new Headers(init?.headers);
    assert.equal(headers.get('authorization'), null);
    assert.equal(headers.get('cache-control'), 'no-cache');
    return new Response(stream, { headers: { 'content-type': 'application/json' } });
  }});
  const request = outcome(client.repository('acme', 'widgets'));
  try {
    await until(() => b.events.includes('record'));
    assert.deepEqual(b.events, ['acquire', 'record']);
    assert.equal(b.active(), 1);
    assert.equal(request.finished(), false);
  } finally {
    body.enqueue(encoder.encode(JSON.stringify(fixture)));
    body.close();
  }
  const result = await request.result;
  assert.deepEqual(result, { value: { upstreamId: 294, owner: 'acme', name: 'widgets', defaultBranch: 'main' } });
  assert.deepEqual(b.events, ['acquire', 'record', 'release']);
  assert.equal(b.active(), 0);
  assert.equal(fetchCalls, 1);
});

for (const [name, status, headers, expectedStatus, retryable] of [
  ['redirect', 302, { location: 'https://api.github.com/repositories/294' }, 502, true],
  ['not-found', 404, {}, 404, false],
  ['ordinary-forbidden', 403, {}, 403, false],
  ['upstream-failure', 503, {}, 503, true],
  ['secondary-limit', 403, { 'retry-after': '12', 'x-ratelimit-remaining': '37' }, 429, true],
  ['primary-limit', 429, { 'retry-after': '12', 'x-ratelimit-remaining': '0' }, 429, true],
] as const) {
  test('public reservation lasts through actual cancellation: ' + name, async () => {
    const b = budgetSpy(), cancel = deferred<void>();
    let canceled = 0, fetchCalls = 0;
    const stream = new ReadableStream<Uint8Array>({ cancel() { canceled++; return cancel.promise; } });
    const client = createPublicGithubClient({ budget: b.budget, fetch: async () => {
      fetchCalls++;
      return new Response(stream, { status, headers: new Headers(Object.entries(headers)) });
    }});
    const request = outcome(client.repository('acme', 'widgets'));
    try {
      await until(() => canceled === 1);
      assert.equal(b.active(), 1);
      assert.deepEqual(b.events, ['acquire', 'record']);
      assert.equal(request.finished(), false);
      if (expectedStatus === 429) {
        // Pause must already be known even with the failed body still canceling.
        const second = await outcome(client.repository('acme', 'widgets')).result;
        githubError(second, 429, true);
        assert.equal(fetchCalls, 1);
        assert.deepEqual(b.events, ['acquire', 'record']);
      }
    } finally { cancel.resolve(undefined); }
    const error = githubError(await request.result, expectedStatus, retryable);
    assert.equal(canceled, 1);
    assert.equal(b.active(), 0);
    assert.equal(fetchCalls, 1);
    assert.deepEqual(b.events, ['acquire', 'record', 'release']);
    if (expectedStatus === 429) assert.ok(typeof error.resetAt === 'number' && error.resetAt > Math.floor(Date.now() / 1000));
  });
}

test('rejected cancellation preserves sanitized status and releases once', async () => {
  const b = budgetSpy();
  const stream = new ReadableStream<Uint8Array>({ cancel() { return Promise.reject(new Error('provider diagnostic must not escape')); } });
  const client = createPublicGithubClient({ budget: b.budget, fetch: async () => new Response(stream, { status: 404 }) });
  const error = githubError(await outcome(client.repository('acme', 'widgets')).result, 404, false);
  assert.doesNotMatch(error.message, /provider diagnostic/);
  assert.deepEqual(b.events, ['acquire', 'record', 'release']);
  assert.equal(b.active(), 0);
});

test('public transport rejection consumes and releases one reservation without response headers', async () => {
  const b = budgetSpy();
  const client = createPublicGithubClient({ budget: b.budget, fetch: async () => { throw new Error('internal provider diagnostic'); } });
  const error = githubError(await outcome(client.repository('acme', 'widgets')).result, 503, true);
  assert.doesNotMatch(error.message, /internal provider diagnostic/);
  assert.deepEqual(b.events, ['acquire', 'release']);
  assert.equal(b.active(), 0);
});

test('public malformed UTF-8 is not accepted as repository metadata', async () => {
  const b = budgetSpy();
  // Construct complete JSON with a single invalid byte inside the branch string.
  const prefix = encoder.encode(JSON.stringify(fixture).split('"main"')[0] + '"ma');
  const suffix = encoder.encode('n"}');
  const malformed = new Uint8Array(prefix.length + 1 + suffix.length);
  malformed.set(prefix); malformed[prefix.length] = 0xff; malformed.set(suffix, prefix.length + 1);
  const client = createPublicGithubClient({ budget: b.budget, fetch: async () => new Response(malformed) });
  githubError(await outcome(client.repository('acme', 'widgets')).result, 502, true);
  assert.deepEqual(b.events, ['acquire', 'record', 'release']);
  assert.equal(b.active(), 0);
});

test('public JSON decode failures remain kind-specific and do not leak body', async () => {
  for (const repository of [true, false]) {
    const b = budgetSpy();
    const client = createPublicGithubClient({ budget: b.budget, fetch: async () => new Response('not valid PRIVATE_BODY_MARKER') });
    const p: Promise<unknown> = repository ? client.repository('acme', 'widgets') : client.pull('acme', 'widgets', 1);
    const error = githubError(await outcome(p).result, 502, repository);
    assert.doesNotMatch(error.message, /PRIVATE_BODY_MARKER/);
    assert.deepEqual(b.events, ['acquire', 'record', 'release']);
  }
});

test('legacy authenticated client keeps original token and request options', async () => {
  const b = budgetSpy();
  const client = createGithubClient({ token: 'fixture-only-token', budget: b.budget, fetch: async (_input, init) => {
    const headers = new Headers(init?.headers);
    assert.equal(headers.get('authorization'), 'Bearer fixture-only-token');
    assert.equal(headers.get('cache-control'), null);
    assert.equal(init?.redirect, undefined);
    assert.equal(init?.cache, undefined);
    assert.equal(init?.credentials, undefined);
    return new Response(JSON.stringify(fixture));
  }});
  assert.deepEqual(await client.repository('acme', 'widgets'), { owner: 'acme', name: 'widgets', defaultBranch: 'main' });
  assert.deepEqual(b.events, ['acquire', 'release', 'record']);
  assert.equal(b.active(), 0);
});

test('public caller abort waits for actual reader cancellation before releasing', async () => {
  const b = budgetSpy(), cancel = deferred<void>();
  const caller = new AbortController();
  let canceled = 0;
  // No bytes arrive. The injected transport deliberately ignores AbortSignal.
  const stream = new ReadableStream<Uint8Array>({ cancel() { canceled++; return cancel.promise; } });
  const client = createPublicGithubClient({ budget: b.budget, fetch: async () => new Response(stream) });
  const request = outcome(client.repository('acme', 'widgets', caller.signal));
  try {
    await until(() => b.events.includes('record'));
    caller.abort();
    await until(() => canceled === 1);
    assert.equal(request.finished(), false);
    assert.equal(b.active(), 1);
  } finally { caller.abort(); cancel.resolve(undefined); }
  githubError(await request.result, 503, true);
  assert.equal(b.active(), 0);
  assert.deepEqual(b.events, ['acquire', 'record', 'release']);
});

test('public body read failure is a sanitized retryable 503', async () => {
  const b = budgetSpy();
  const stream = new ReadableStream<Uint8Array>({
    pull(controller) { controller.error(new Error('PRIVATE_STREAM_ERROR')); }
  });
  const client = createPublicGithubClient({ budget: b.budget, fetch: async () => new Response(stream) });
  const error = githubError(await outcome(client.repository('acme', 'widgets')).result, 503, true);
  assert.doesNotMatch(error.message, /PRIVATE_STREAM_ERROR/);
  assert.deepEqual(b.events, ['acquire', 'record', 'release']);
  assert.equal(b.active(), 0);
});

for (const [label, status, headers] of [
  ['declared oversize', 200, { 'content-length': String(16 * 1024 * 1024 + 1) }],
  ['malformed declared length', 200, { 'content-length': 'invalid' }],
  ['partial HTTP body', 206, {}],
] as const) {
  test('public rejects ' + label + ' and awaits cancellation', async () => {
    const b = budgetSpy(), cancel = deferred<void>();
    let canceled = 0;
    const stream = new ReadableStream<Uint8Array>({ cancel() { canceled++; return cancel.promise; } });
    const client = createPublicGithubClient({ budget: b.budget, fetch: async () =>
      new Response(stream, { status, headers: new Headers(Object.entries(headers)) }) });
    const request = outcome(client.repository('acme', 'widgets'));
    try {
      await until(() => canceled === 1);
      assert.equal(b.active(), 1);
      assert.equal(request.finished(), false);
    } finally { cancel.resolve(undefined); }
    githubError(await request.result, 503, true);
    assert.deepEqual(b.events, ['acquire', 'record', 'release']);
    assert.equal(b.active(), 0);
  });
}

test('public body actual decoded byte ceiling cannot be bypassed by a small encoded length', async () => {
  const b = budgetSpy(), cancel = deferred<void>();
  let produced = 0, canceled = 0;
  const chunk = new Uint8Array(64 * 1024);
  const stream = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (produced === 300) { controller.close(); return; }
      produced++;
      controller.enqueue(chunk);
    },
    cancel() { canceled++; return cancel.promise; }
  });
  const client = createPublicGithubClient({ budget: b.budget, fetch: async () =>
    new Response(stream, { headers: { 'content-length': '1', 'content-encoding': 'gzip' } }) });
  const request = outcome(client.repository('acme', 'widgets'));
  try {
    await until(() => canceled === 1);
    assert.ok(produced >= 257 && produced <= 259, 'bounded actual body reads including a possible stream prefetch');
    assert.equal(request.finished(), false);
    assert.equal(b.active(), 1);
  } finally { cancel.resolve(undefined); }
  githubError(await request.result, 503, true);
  assert.deepEqual(b.events, ['acquire', 'record', 'release']);
});

test('public tiny/zero-length chunks are bounded independently of body bytes', async () => {
  const b = budgetSpy();
  let produced = 0;
  const zero = new Uint8Array(0);
  const stream = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (produced === 65_540) { controller.close(); return; }
      produced++;
      controller.enqueue(zero);
    }
  });
  const client = createPublicGithubClient({ budget: b.budget, fetch: async () => new Response(stream) });
  githubError(await outcome(client.repository('acme', 'widgets')).result, 503, true);
  assert.ok(produced >= 65_537 && produced <= 65_539, 'bounded count independent of accumulated bytes');
  assert.deepEqual(b.events, ['acquire', 'record', 'release']);
});

test('public identity length mismatch is rejected, encoded length is not decoded length', async () => {
  const data = encoder.encode(JSON.stringify(fixture));
  const truncated = createPublicGithubClient({ fetch: async () =>
    new Response(data, { headers: { 'content-length': String(data.length + 1) } }) });
  githubError(await outcome(truncated.repository('acme', 'widgets')).result, 503, true);
  const compressed = createPublicGithubClient({ fetch: async () =>
    new Response(data, { headers: { 'content-length': '1', 'content-encoding': 'gzip' } }) });
  assert.deepEqual(await compressed.repository('acme', 'widgets'), {
    upstreamId: 294, owner: 'acme', name: 'widgets', defaultBranch: 'main'
  });
});


test('late rate-limit response after ignored caller abort pauses before owned cancellation', async () => {
  const b = budgetSpy(), headers = deferred<Response>(), cancel = deferred<void>();
  const caller = new AbortController();
  let calls = 0, canceled = 0;
  const stream = new ReadableStream<Uint8Array>({ cancel() { canceled++; return cancel.promise; } });
  const client = createPublicGithubClient({ budget: b.budget, fetch: async () => {
    calls++; return headers.promise;
  }});
  const request = outcome(client.repository('acme', 'widgets', caller.signal));
  try {
    await until(() => calls === 1);
    caller.abort();
    await new Promise<void>(resolve => setImmediate(resolve));
    assert.equal(request.finished(), false);
    assert.deepEqual(b.events, ['acquire']);
    assert.equal(b.active(), 1);
    headers.resolve(new Response(stream, { status: 429, headers: { 'retry-after': '12' } }));
    await until(() => canceled === 1);
    assert.deepEqual(b.events, ['acquire', 'record']);
    assert.equal(b.active(), 1);
    githubError(await outcome(client.repository('acme', 'other')).result, 429, true);
    assert.equal(calls, 1);
    assert.equal(request.finished(), false);
  } finally { caller.abort(); headers.resolve(new Response(null, { status: 429 })); cancel.resolve(undefined); }
  githubError(await request.result, 429, true);
  assert.deepEqual(b.events, ['acquire', 'record', 'release']);
  assert.equal(b.active(), 0);
});

test('late 404 after caller abort cannot become authoritative missing evidence', async () => {
  const b = budgetSpy(), headers = deferred<Response>(), cancel = deferred<void>();
  const caller = new AbortController();
  let calls = 0, canceled = 0;
  const stream = new ReadableStream<Uint8Array>({ cancel() { canceled++; return cancel.promise; } });
  const client = createPublicGithubClient({ budget: b.budget, fetch: async () => { calls++; return headers.promise; } });
  const request = outcome(client.repository('acme', 'widgets', caller.signal));
  try {
    await until(() => calls === 1);
    caller.abort();
    headers.resolve(new Response(stream, { status: 404 }));
    await until(() => canceled === 1);
    assert.equal(request.finished(), false);
    assert.equal(b.active(), 1);
  } finally { caller.abort(); headers.resolve(new Response(null, { status: 404 })); cancel.resolve(undefined); }
  githubError(await request.result, 503, true);
  assert.deepEqual(b.events, ['acquire', 'record', 'release']);
  assert.equal(b.active(), 0);
});

test('foreign or followed response can neither supply quota nor public identity', async () => {
  for (const followed of [false, true]) {
    const b = budgetSpy();let canceled = 0;
    const stream = new ReadableStream<Uint8Array>({ cancel() { canceled++; } });
    const response = new Response(stream, { headers: { 'x-ratelimit-remaining': '60', 'x-ratelimit-reset': '4000000000' } });
    if (followed) Object.defineProperty(response, 'redirected', { value: true });
    else Object.defineProperty(response, 'url', { value: 'https://private.invalid/other' });
    const client = createPublicGithubClient({ budget: b.budget, fetch: async () => response });
    githubError(await outcome(client.repository('acme', 'widgets')).result, 502, true);
    assert.equal(canceled, 1);
    assert.deepEqual(b.events, ['acquire', 'release']);
    assert.equal(b.active(), 0);
  }
});

test('actual public reader preserves same-key visibility transport after checker timeout', async () => {
  const b = budgetSpy(), cancel = deferred<void>();
  const binding: VisibilityBinding = { repositoryId: 1, owner: 'acme', name: 'widgets', upstreamId: 294, artifactKey: 'fixture-artifact' };
  let wall = 100_000, tick = 0, calls = 0, canceled = 0, blocked = false;
  const stream = new ReadableStream<Uint8Array>({ cancel() { canceled++; return cancel.promise; } });
  const client = createPublicGithubClient({ budget: b.budget, fetch: async () => {
    calls++; return calls === 1 ? new Response(stream) : Response.json(fixture);
  }});
  const store = {
    importIdentity: (owner: string, name: string) => owner === binding.owner && name === binding.name ? { ...binding, blocked } : undefined,
    blockImportIdentity: (id: number, key: string) => { if (id === binding.repositoryId && key === binding.artifactKey) blocked = true; },
  };
  const checker = createRepositoryProofChecker({ store, github: client, now: () => wall, monotonicNow: () => tick,
    ttlMs: 1_000, timeoutMs: 20, retryMs: 10, maxConcurrent: 2, maxChecksPerHour: 8, maxProofs: 8 });
  const advance = () => { wall += 11; tick += 11; };
  try {
    assert.equal((await checker.acquire(binding)).state, 'unavailable');
    await until(() => canceled === 1);
    advance(); // Retry backoff elapsed, but exact owned transport still exists.
    assert.equal((await checker.acquire(binding, { fresh: true })).state, 'unavailable');
    assert.equal(calls, 1);
    assert.equal(b.active(), 1);
    assert.equal(checker.current(binding), undefined);
    assert.equal(blocked, false);
  } finally { cancel.resolve(undefined); }
  await until(() => b.active() === 0);
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.equal(checker.current(binding), undefined);
  assert.equal(blocked, false);
  advance();
  assert.equal((await checker.acquire(binding, { fresh: true })).state, 'verified');
  assert.equal(calls, 2);
  assert.equal(b.active(), 0);
});
