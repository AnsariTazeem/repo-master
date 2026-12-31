import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import { test } from 'node:test';
import { repositoryDataKey, withRepositoryFence } from '../src/server/access/index.ts';
import { createApp, type AppOptions } from '../src/server/app.ts';
import { registerLocalGitCheckout } from '../src/server/git/public-fetch-policy.ts';
import { indexRevision } from '../src/server/indexing/index-revision.ts';
import { createRepositoryProofChecker } from '../src/server/jobs/repository-visibility.ts';
import { localRepositoryPath } from '../src/server/merges/index.ts';
import { createPublicGithubClient } from '../src/server/repositories/github.ts';
import { openStore } from '../src/server/store/store.ts';
import { newVisitorId, visitorCookieName } from '../src/server/visitors/index.ts';
import { createSourceRepository, gitIn } from './support/blobless-repo.ts';

const repository = 'acme/widgets';
const path = 'src/value.ts';
const question = 'Where is the fixtureValue function defined in the source?';
const modes = ['retrieve', 'chat', 'stream-flag', 'stream-accept'] as const;
type Mode = typeof modes[number];
const streamMode = (mode: Mode) => mode.startsWith('stream-');
const cookies = (visitor: string) => ({ cookie: visitorCookieName + '=' + visitor });

function ask(app: ReturnType<typeof createApp>, mode: Mode, body: Record<string, unknown>, visitor?: string) {
  return app.inject({
    method: 'POST',
    url: mode === 'retrieve' ? '/api/retrieve' : '/api/chat',
    headers: { ...(visitor ? cookies(visitor) : {}), ...(mode === 'stream-accept' ? { accept: 'text/event-stream' } : {}) },
    payload: { repository, question, ranker: 'auto', ...body, ...(mode === 'stream-flag' ? { stream: true } : {}) },
  });
}

test('strict explicit retrieval and chat revisions require catalogue authority before work or streaming', {
  skip: process.platform !== 'linux',
  timeout: 90_000,
}, async t => {
  const root = mkdtempSync(join(tmpdir(), 'catalogued-post-pins-'));
  const source = createSourceRepository();
  const store = openStore(':memory:', [], { verifiedRuntime: true });
  const previousEnv = { PATH: process.env.PATH, REPO_MASTER_TEST_POST_GIT_COUNTER: process.env.REPO_MASTER_TEST_POST_GIT_COUNTER,
    SIE_API_KEY: process.env.SIE_API_KEY };
  const shutdown: Array<() => Promise<void>> = [];
  let release: (() => void) | undefined;
  t.after(async () => {
    for (const [key, value] of Object.entries(previousEnv)) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
    for (const close of shutdown) await close();
    release?.();
    store.close();
    source.remove();
    rmSync(root, { recursive: true, force: true });
  });

  const change = (marker: string) => source.commit({
    [path]: "export function fixtureValue() { return '" + marker + "'; }\n",
  }, 'Change ' + marker);
  const before = change('before');
  const landed = change('landed');
  const head = change('current-head');
  const next = change('next-head');
  gitIn(source.dir, 'checkout', '--quiet', '-b', 'other-branch', before);
  const foreign = change('foreign-only');
  const queued = change('queued-only');
  const failed = change('failed-only');
  gitIn(source.dir, 'checkout', '--quiet', 'main');
  const pins = [before, landed, head, next, foreign, queued, failed];
  assert.equal(new Set(pins).size, pins.length);
  for (const revision of pins) assert.equal(gitIn(source.dir, 'cat-file', '-t', revision), 'commit');

  const imported = store.enqueueImport({ owner: 'acme', name: 'widgets', defaultBranch: 'main', upstreamId: 702 }, 1);
  const job = store.claimJob(2, 1000);
  assert.ok(job && job.id === imported.jobId && store.completeJob(job,2));
  store.setBrowsable(imported.repositoryId, head);
  store.saveMerge(imported.repositoryId, {
    number: 7, url: 'https://github.com/acme/widgets/pull/7', before, landed, status: 'ready', basis: 'squash',
  });
  store.saveMerge(imported.repositoryId, {
    number: 8, url: 'https://github.com/acme/widgets/pull/8', before, landed: queued, status: 'queued',
  });
  store.saveMerge(imported.repositoryId, {
    number: 9, url: 'https://github.com/acme/widgets/pull/9', before, landed: failed, status: 'failed',
  });
  const binding = store.accessIdentity('acme', 'widgets');
  const member = newVisitorId(), stranger = newVisitorId();
  assert.ok(binding && store.addBound(member, binding));
  const artifactPath = localRepositoryPath(root, binding);
  mkdirSync(dirname(artifactPath), { recursive: true });
  symlinkSync(source.dir, artifactPath);
  release = registerLocalGitCheckout(artifactPath);

  // Seed real retained graph data under this fixture's exact artifact namespace.
  // The foreign commit is both resident and already indexed; declining to start
  // indexing is not enough to enforce the revision boundary.
  await withRepositoryFence({
    repository, dataKey: repositoryDataKey(binding), assert: () => {
      assert.equal(store.memberIdentity(member, 'acme', 'widgets')?.artifactKey, binding.artifactKey);
    },
  }, async () => {
    for (const revision of [before, landed, head, next, foreign]) {
      await indexRevision({ graph: store.graph, repository, repositoryPath: artifactPath, commit: revision, changedPaths: [path] });
      assert.ok(store.graph.findSnapshot({ repository, commit: revision }));
      assert.ok(store.graph.readNodes({ repository, commit: revision }, {}).some(node => node.name === 'fixtureValue'));
    }
  });

  // Counters are on execution boundaries, not guesses derived from response text.
  const gitDirectory = join(root, 'bin');
  mkdirSync(gitDirectory);
  const counter = join(root, 'git-count.txt');
  writeFileSync(counter, '');
  writeFileSync(join(gitDirectory, 'git'), [
    '#!/bin/sh',
    'printf "git\\n" >> "$REPO_MASTER_TEST_POST_GIT_COUNTER"',
    'exec /usr/bin/git "$@"',
    '',
  ].join('\n'), { mode: 0o700 });
  process.env.PATH = gitDirectory + delimiter + (previousEnv.PATH ?? '/usr/bin:/bin');
  process.env.REPO_MASTER_TEST_POST_GIT_COUNTER = counter;
  process.env.SIE_API_KEY = 'fixture-local-only';
  const gitCalls = () => readFileSync(counter, 'utf8').trim().split('\n').filter(Boolean).length;
  const effects = { embedding: 0, priority: 0, reindex: 0, graph: 0, semantic: 0, cacheRead: 0, cacheWrite: 0,
    rank: 0, screen: 0, model: 0, unexpectedFetch: 0 };
  const snapshot = () => ({ ...effects, git: gitCalls() });
  const graph = new Proxy(store.graph, {
    get(target, property, receiver) {
      const method = Reflect.get(target, property, receiver);
      if (typeof method !== 'function') return method;
      return (...args: unknown[]) => {
        effects.graph++;
        return Reflect.apply(method, target, args);
      };
    },
  });
  const queue: NonNullable<AppOptions['queue']> = {
    requestEmbedding() { effects.embedding++; },
    prioritize() { effects.priority++; },
    reindexStale() { effects.reindex++; return false; },
    health() {
      const idle = { queued: 0, running: 0, oldestWaitSeconds: 0 };
      return { index: idle, embed: idle, embeddingTokens: { today: 0, dailyLimit: 1000 } };
    },
  };
  const semantic: NonNullable<AppOptions['semantic']> = {
    async search() { effects.semantic++; return { status: 'unavailable', reason: 'Fixture lexical fallback' }; },
    progress() { return undefined; },
  };
  const cache = {
    get(key: string) { effects.cacheRead++; return store.sieCache.get(key); },
    set(key: string, value: string) { effects.cacheWrite++; store.sieCache.set(key, value); },
  };
  // Exercise permitted provider seams with inline fake responses. Un-injected
  // fetches are trapped even on the deliberately vulnerable pre-fix baseline.
  t.mock.method(globalThis, 'fetch', async () => {
    effects.unexpectedFetch++;
    throw new Error('Only fixture transports are permitted');
  });
  const baseUrl = 'https://provider.fixture.invalid';
  const fetchModel: typeof fetch = async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    assert.equal(url.origin, baseUrl);
    const body = JSON.parse(String(init?.body ?? '{}'));
    if (url.pathname.startsWith('/v1/score/')) {
      effects.rank++;
      return Response.json({ scores: body.items.map(({ id }: { id: string }, rank: number) => ({ item_id: id, score: 1 / (rank + 1) })) });
    }
    if (url.pathname.startsWith('/v1/extract/')) {
      effects.screen++;
      const labels = body.params?.labels as string[] | undefined;
      const label = labels?.find(value => value === 'safe request' || value === 'question about source code in the repository');
      return Response.json({ items: [{ classifications: label ? [{ label, score: 0.99 }] : [], entities: [] }] });
    }
    assert.equal(url.pathname, '/v1/chat/completions');
    effects.model++;
    return new Response([
      'data: ' + JSON.stringify({ choices: [{ delta: { content: 'fixtureValue is defined in the source [1].' } }] }),
      'data: ' + JSON.stringify({ choices: [], usage: { prompt_tokens: 10, completion_tokens: 5 } }),
      'data: [DONE]',
      '',
    ].join('\n\n'), { headers: { 'content-type': 'text/event-stream' } });
  };
  let upstreamReads = 0;
  const github = createPublicGithubClient({ fetch: async input => {
    const url = new URL(String(input));
    assert.equal(url.origin, 'https://api.github.com');
    assert.equal(url.pathname, '/repos/acme/widgets');
    upstreamReads++;
    return Response.json({ id: 702, owner: { login: 'acme' }, name: 'widgets',
      full_name: repository, default_branch: 'main', private: false, visibility: 'public' });
  }});
  const checker = createRepositoryProofChecker({ store, github });
  const app = createApp({
    store, visitors: store, repositoryAccess: { store, checker }, gitRoot: root,
    graph, queue, semantic, chat: { cache, call: { fetch: fetchModel, baseUrl, sleep: async () => {} } },
    rerank: { fetch: fetchModel, baseUrl, maxRetries: 0 },
  });
  shutdown.push(() => app.close());
  const access = await app.inject({ method: 'POST', url: '/api/repositories/' + repository + '/access', headers: cookies(member) });
  assert.equal(access.statusCode, 200, access.body);
  const readsBefore = upstreamReads;

  const allowed = async (mode: Mode, body: Record<string, unknown>, revision: string, merge?: number) => {
    const response = await ask(app, mode, body, member);
    assert.equal(response.statusCode, 200, mode + ': ' + response.body);
    if (mode === 'retrieve') {
      const result = response.json();
      assert.equal(result.state, 'available', response.body);
      assert.equal(result.revision, revision);
      assert.equal(result.merge, undefined);
      assert.ok(result.evidence.some((item: { commit: string; path: string; text: string }) =>
        item.commit === revision && item.path === path && item.text.includes('fixtureValue')));
      assert.ok(result.evidence.every((item: { commit: string }) => item.commit === revision));
      return;
    }
    let scope: any, citations: any[], log: string;
    if (streamMode(mode)) {
      assert.match(String(response.headers['content-type']), /text\/event-stream/);
      const events = response.body.split('\n\n').filter(line => line.startsWith('data: ')).map(line => JSON.parse(line.slice(6)));
      assert.ok(!events.some(event => event.type === 'error'), response.body);
      scope = events.find(event => event.type === 'start')?.scope;
      citations = events.find(event => event.type === 'citations')?.citations ?? [];
      log = events.find(event => event.type === 'done')?.log;
    } else {
      const result = response.json();
      ({ scope, citations, log } = result);
    }
    assert.equal(scope?.revision, revision);
    assert.equal(scope?.merge, merge);
    assert.ok(citations.some(citation => citation.path === path && citation.revision === revision), response.body);
    assert.ok(citations.every(citation => citation.revision === revision || (merge !== undefined && citation.revision === before)));
    assert.ok(log);
    const trace = await app.inject({ url: log, headers: cookies(member) });
    assert.equal(trace.statusCode, 200, trace.body);
    assert.equal(trace.json().scope.revision, revision);
    assert.equal(trace.json().scope.merge, merge);
  };
  const denied = async (mode: Mode, body: Record<string, unknown>, status = 404, visitor = member, generic = status === 404) => {
    const counts = snapshot();
    const response = await ask(app, mode, body, visitor);
    assert.equal(response.statusCode, status, mode + ': ' + response.body);
    if (generic) assert.deepEqual(response.json(), { error: 'Unknown revision' });
    assert.match(String(response.headers['content-type']), /application\/json/);
    assert.equal(response.headers.etag, undefined);
    assert.ok(!response.body.includes('fixtureValue') && !response.body.includes('data: ') && !response.body.includes('/api/chat/'));
    assert.deepEqual(snapshot(), counts, mode + ' must not reach execution boundaries');
  };
  const absent40 = 'f'.repeat(40), absent64 = 'f'.repeat(64);

  for (const mode of modes) await t.test(mode + ' rejects unlisted and malformed pins before execution', async () => {
    const counts = snapshot();
    await allowed(mode, { revision: head }, head);
    assert.ok(effects.embedding > counts.embedding && effects.graph > counts.graph && gitCalls() > counts.git, mode + ' positive execution control');
    assert.ok(effects.semantic > counts.semantic && effects.rank > counts.rank, mode + ' positive search control');
    if (streamMode(mode)) assert.ok(effects.cacheRead > counts.cacheRead && effects.model > counts.model, mode + ' positive cache/model control');
    for (const revision of [foreign, queued, failed, next, absent40, absent64]) await denied(mode, { revision });
    for (const revision of ['HEAD', 'other-branch', head.slice(0, 12), head.toUpperCase()]) await denied(mode, { revision }, 400);
    await denied(mode, { revision: head }, 404, stranger, false);
    for (const revision of [before, landed]) await allowed(mode, { revision }, revision);
  });

  await t.test('explicit and usable merge precedence remains different for retrieval and chat', async () => {
    await allowed('retrieve', { revision: head, merge: 7 }, head);
    await allowed('retrieve', { revision: head, merge: 8 }, head);
    await allowed('chat', { revision: head, merge: 7 }, landed, 7);
    await allowed('stream-flag', { revision: head, merge: 7 }, landed, 7);
    for (const mode of modes) {
      await denied(mode, { revision: foreign, merge: 7 });
      await denied(mode, { revision: 'HEAD', merge: 7 }, 400);
    }
  });

  for (const mode of ['chat', 'stream-flag', 'stream-accept'] as const) await t.test(mode + ' checks the effective landed pin as well as the supplied pin', async () => {
    // The valid supplied head cannot confer authority on a queued/failed merge's
    // different effective landed pin. These commits are not catalogue roles.
    await denied(mode, { revision: head, merge: 8 });
    await denied(mode, { revision: head, merge: 9 });
  });

  await t.test('implicit revision and merge requests still use their existing selections', async () => {
    await allowed('chat', {}, head);
    await allowed('chat', { merge: 7 }, landed, 7);
    await allowed('stream-accept', { merge: 7 }, landed, 7);
    for (const body of [{}, { merge: 7 }]) {
      const response = await ask(app, 'retrieve', body, member);
      assert.equal(response.statusCode, 200, response.body);
      const result = response.json();
      assert.equal(result.state, 'available');
      assert.deepEqual(result.coverage.merges, [7]);
      assert.ok(result.evidence.length > 0 && result.evidence.every((item: { commit: string }) => [before, landed].includes(item.commit)));
    }
  });

  await t.test('a warmed, indexed former head cannot outlive the catalogue', async () => {
    await allowed('retrieve', { revision: head }, head);
    await allowed('chat', { revision: head }, head);
    store.setBrowsable(imported.repositoryId, next);
    for (const mode of modes) {
      await denied(mode, { revision: head });
      await allowed(mode, { revision: next }, next);
    }
  });

  await t.test('legacy explicit retrieval and chat preserve resident indexed revisions and plausible ref syntax', async () => {
    const legacyStore = openStore(':memory:', []);
    const legacyPath = join(root, 'acme', 'widgets.git');
    mkdirSync(dirname(legacyPath), { recursive: true });
    symlinkSync(source.dir, legacyPath);
    const legacy = createApp({ gitRoot: root, graph: legacyStore.graph, catalog: [
      { owner: 'acme', name: 'widgets', defaultBranch: 'main', headRevision: next, merges: [] },
    ] });
    try {
      await indexRevision({ graph: legacyStore.graph, repository, repositoryPath: legacyPath, commit: foreign, changedPaths: [path] });
      const result = await ask(legacy, 'retrieve', { revision: foreign, ranker: 'baseline' });
      assert.equal(result.statusCode, 200, result.body);
      assert.equal(result.json().state, 'available');
      assert.ok(result.json().evidence.some((item: { commit: string; text: string }) => item.commit === foreign && item.text.includes('foreign-only')));
      const chat = await ask(legacy, 'chat', { revision: foreign, ranker: 'baseline' });
      assert.equal(chat.statusCode, 200, chat.body);
      assert.equal(chat.json().scope.revision, foreign);
      assert.ok(chat.json().citations.some((citation: { revision: string }) => citation.revision === foreign));
      const plausibleRef = await ask(legacy, 'retrieve', { revision: 'HEAD', ranker: 'baseline' });
      assert.equal(plausibleRef.statusCode, 200, plausibleRef.body);
      assert.equal(plausibleRef.json().state, 'unavailable');
    } finally { await legacy.close(); legacyStore.close(); }
  });


  await t.test('strict implicit chat checks effective and both selected comparison pins before any work', async () => {
    const chatModes = ['chat', 'stream-flag', 'stream-accept'] as const;
    const add = (number: number, beforePin: string, landedPin: string, status: 'queued' | 'failed' | 'ready') =>
      store.saveMerge(imported.repositoryId, {
        number, url: 'https://github.com/acme/widgets/pull/' + number, before: beforePin, landed: landedPin, status,
        ...(status === 'ready' ? { basis: 'squash' as const } : {}),
      });
    const implicit = async () => {
      for (const mode of chatModes) await allowed(mode, {}, next);
    };

    // Existing queued and failed roles are not authoritative on omission.
    for (const mode of chatModes) {
      await denied(mode, { merge: 8 });
      await denied(mode, { merge: 9 });
    }
    await implicit();

    // With no head, the existing fallback must still be a catalogued pin.
    store.setBrowsable(imported.repositoryId, '');
    for (const mode of chatModes) await denied(mode, {});
    add(10, before, next, 'ready');
    await implicit();
    store.setBrowsable(imported.repositoryId, next);

    // A usable pin belonging to the head or another merge does not authorize
    // an unavailable selected PR's comparison or label.
    add(11, foreign, next, 'queued');
    add(12, foreign, landed, 'failed');
    for (const mode of chatModes) {
      await denied(mode, { merge: 11 });
      await denied(mode, { merge: 12 });
      await denied(mode, { revision: next, merge: 11 });
    }

    // Even a ready row cannot authorize malformed comparison pins.
    add(13, 'HEAD', next, 'ready');
    add(14, before, 'HEAD', 'ready');
    for (const mode of chatModes) {
      await denied(mode, { merge: 13 }, 400);
      await denied(mode, { revision: next, merge: 13 }, 400);
      await denied(mode, { merge: 14 }, 400);
    }

    // Neither a malformed implicit head nor a malformed fallback may read Git.
    store.setBrowsable(imported.repositoryId, 'HEAD');
    for (const mode of chatModes) await denied(mode, {}, 400);
    store.setBrowsable(imported.repositoryId, '');
    for (const mode of chatModes) await denied(mode, {}, 400);
    add(15, before, '', 'queued');
    for (const mode of chatModes) {
      const counts = snapshot();
      const response = await ask(app, mode, {}, member);
      assert.equal(response.statusCode, 400, response.body);
      assert.deepEqual(response.json(), { error: 'A revision or a merged pull request is required' });
      assert.match(String(response.headers['content-type']), /application\/json/);
      assert.deepEqual(snapshot(), counts);
    }
    store.setBrowsable(imported.repositoryId, next);
  });

  assert.ok(effects.cacheRead > 0 && effects.cacheWrite > 0 && effects.screen > 0 && effects.model > 0);
  assert.equal(effects.unexpectedFetch, 0);
  assert.equal(upstreamReads, readsBefore, 'passive requests must not contact upstream authority');
});
