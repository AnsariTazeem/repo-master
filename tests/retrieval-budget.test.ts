import { deepStrictEqual, match, ok, rejects, strictEqual } from 'node:assert/strict';
import { mkdirSync, renameSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { repositoryDataKey, withRepositoryFence } from '../src/server/access/index.ts';
import { createApp } from '../src/server/app.ts';
import { registerLocalGitCheckout } from '../src/server/git/public-fetch-policy.ts';
import { retrieveEvidence, type RetrievalResult } from '../src/server/retrieval/retrieve.ts';
import { createMergeRepo } from './support/merge-repo.ts';

test('repository retrieval stops at the first excess usable PR before Git or provider access', async () => {
  const merge = { number: 1, url: 'u', before: 'a'.repeat(40), landed: 'b'.repeat(40) };
  const merges = Array.from({ length: 10000 }, (_, i) => ({ ...merge, number: i + 1 }));
  Object.defineProperty(merges, 17, { get() { throw new Error('read past the first excess PR'); } });
  const result = await retrieveEvidence({ owner: 'acme', name: 'app', defaultBranch: 'main', merges }, undefined, 'helper', 1, {
    get gitRoot(): never { throw new Error('started Git lookup'); },
    get semantic(): never { throw new Error('started semantic search'); },
    get rerank(): never { throw new Error('started reranking'); },
  });
  strictEqual(result.state, 'unavailable');
  match(result.reason, /16 .*PRs.*specify.*merge/i);
  ok(!('evidence' in result));
});

test('the route defers embedding until admission and preserves exact PR citations after denial', async (context) => {
  const repo = createMergeRepo(context, { 'a.ts': 'export const helper = 1;' }, { 'a.ts': 'export const helper = 2;' });
  const repository = repo.repository(Array.from({ length: 17 }, (_, i): [number, number, number] => [i + 1, 0, 1]));
  repository.merges[16].status = 'partial';
  const calls: string[] = [];
  const app = createApp({
    gitRoot: repo.root, catalog: [repository],
    queue: {
      requestEmbedding: () => calls.push('embed'),
      prioritize: (_owner, _name, number) => calls.push(`prioritize ${number}`),
      reindexStale: () => false,
      health: () => { throw new Error('unexpected health check'); },
    },
  });
  context.after(async () => { await app.close(); });
  const ask = async (merge?: number) => {
    const response = await app.inject({
      method: 'POST', url: '/api/retrieve',
      payload: { repository: 'acme/app', question: 'helper', ranker: 'baseline', limit: 50, merge },
    });
    strictEqual(response.statusCode, 200);
    return response.json() as RetrievalResult;
  };
  strictEqual((await ask()).state, 'unavailable');
  deepStrictEqual(calls, []);
  const exact = await ask(17);
  deepStrictEqual(calls, ['embed', 'prioritize 17']);
  strictEqual(exact.state, 'available');
  deepStrictEqual(exact.coverage.merges, [17]);
  ok(exact.evidence.length > 0);
  for (const item of exact.evidence) {
    strictEqual(item.merge, 17);
    strictEqual(item.commit, repo.commits[1]);
    strictEqual(item.path, 'a.ts');
    ok(item.text.includes('helper = 2'));
  }
  repository.merges[0].status = 'failed';
  const all = await ask();
  strictEqual(all.state, 'available');
  deepStrictEqual(all.coverage.merges, Array.from({ length: 16 }, (_, i) => i + 2));
  ok(all.evidence.some((item) => item.id === exact.evidence[0].id));
  deepStrictEqual(calls, ['embed', 'prioritize 17', 'embed']);
});

test('counts changed paths across PRs before collecting even the first pool', async (context) => {
  const files = Object.fromEntries(Array.from({ length: 40 }, (_, i) => [`${i}.txt`, 'helper\n']));
  const repo = createMergeRepo(context, { 'base.txt': 'base' }, files, { 'extra.txt': 'helper\n' });
  const repository = repo.repository([[2, 0, 2], [1, 0, 1]]);
  const denied = await retrieveEvidence(repository, undefined, 'helper', 1, {
    gitRoot: repo.root,
    onAdmitted: () => { throw new Error('scheduled embedding'); },
    get graph(): never { throw new Error('started impact analysis'); },
    get semantic(): never { throw new Error('started semantic search'); },
  });
  strictEqual(denied.state, 'unavailable');
  match(denied.reason, /80 changed paths.*specify.*merge/i);
  repository.merges[0].landed = repo.commits[1];
  const admitted = await retrieveEvidence(repository, undefined, 'helper', 1, { gitRoot: repo.root, ranker: 'baseline' });
  strictEqual(admitted.state, 'available');
  deepStrictEqual(admitted.coverage.merges, [1, 2]);
  strictEqual(admitted.coverage.poolSize, 80);
  strictEqual(admitted.evidence.length, 1);
});

const artifactKey = '11111111-1111-4111-8111-111111111111';

for (const loss of ['revoked', 'cancelled'] as const) {
  test(`${loss} during Git preflight never admits the embedding queue`, async (context) => {
    const repo = createMergeRepo(context, { a: 'old' }, { a: 'new' });
    const repository = { ...repo.repository([[1, 0, 1]]), artifactKey };
    const checkout = join(repo.root, '.public-imports', artifactKey, 'acme', 'app.git');
    mkdirSync(dirname(checkout), { recursive: true });
    renameSync(join(repo.root, 'acme', 'app.git'), checkout);
    context.after(registerLocalGitCheckout(checkout));
    const controller = new AbortController();
    const error = new Error(loss);
    let revoked = false;
    const queue = { requestEmbedding: context.mock.fn((_owner: string, _name: string) => {}) };
    const pending = withRepositoryFence({
      repository: 'acme/app', dataKey: repositoryDataKey(repository), signal: controller.signal,
      assert() { if (revoked) throw error; },
    }, () => retrieveEvidence(repository, undefined, 'new', 1, {
      gitRoot: repo.root,
      onAdmitted: () => queue.requestEmbedding(repository.owner, repository.name),
      get graph(): never { throw new Error('started collection'); },
      get semantic(): never { throw new Error('started ranking'); },
    }));
    // The scoped Git read yields while preparing the checkout, before the command can complete.
    if (loss === 'revoked') revoked = true;
    else controller.abort(error);
    await rejects(pending, (cause) => cause === error);
    strictEqual(queue.requestEmbedding.mock.callCount(), 0);
  });
}

test('zero ready PRs still admit a valid queue, never a replacement artifact', async (context) => {
  const repository = { owner: 'acme', name: 'app', defaultBranch: 'main', artifactKey, merges: [] };
  const onAdmitted = context.mock.fn(() => {});
  const fence = { repository: 'acme/app', dataKey: repositoryDataKey(repository), assert() {} };
  const ask = () => withRepositoryFence(fence, () => retrieveEvidence(repository, undefined, 'helper', 1, { onAdmitted }));
  const empty = await ask();
  strictEqual(empty.state, 'unavailable');
  match(empty.reason, /no merged PRs ready/);
  strictEqual(onAdmitted.mock.callCount(), 1);
  repository.artifactKey = '22222222-2222-4222-8222-222222222222';
  await rejects(ask(), /identity/);
  strictEqual(onAdmitted.mock.callCount(), 1);
});

test('catalog mutation during admission cannot redirect collection or ranking to new pins', async (context) => {
  const repo = createMergeRepo(context, { a: 'old\n' }, { a: 'helper original\n' }, {
    a: 'helper replacement\n',
    ...Object.fromEntries(Array.from({ length: 81 }, (_, i) => [`extra${i}`, 'helper\n'])),
  });
  const repository = repo.repository([[7, 0, 1]]);
  const ask = (onAdmitted?: () => void) => retrieveEvidence(repository, undefined, 'helper', 5, {
    gitRoot: repo.root, ranker: 'baseline', onAdmitted,
  });
  const original = await ask();
  strictEqual(original.state, 'available');
  ok(original.evidence.some(item => item.merge === 7 && item.commit === repo.commits[1] && item.text.includes('original')));
  const result = await ask(() => {
    Object.assign(repository.merges[0], { number: 9, before: repo.commits[1], landed: repo.commits[2] });
    repository.merges.length = 0;
  });
  deepStrictEqual(result, original);
});

test('inventory output shares a 64 KiB allowance even below the changed-path limit', async (context) => {
  const prefix = ('a'.repeat(170) + '/').repeat(5);
  const files = Object.fromEntries(Array.from({ length: 39 }, (_, i) => [`${prefix}${i}`, 'helper\n']));
  const repo = createMergeRepo(context, { base: 'base' }, files);
  const result = await retrieveEvidence(repo.repository([[1, 0, 1], [2, 0, 1]]), undefined, 'helper', 1, {
    gitRoot: repo.root,
    onAdmitted: () => { throw new Error('admitted excessive inventory'); },
  });
  strictEqual(result.state, 'unavailable');
  match(result.reason, /inventory.*specify.*merge/i);
});

test('a preflight completion at the five-second deadline cannot admit work', async (context) => {
  const repo = createMergeRepo(context, { a: 'old' }, { a: 'helper' });
  let now = performance.now();
  context.mock.method(performance, 'now', () => now);
  const pending = retrieveEvidence(repo.repository([[1, 0, 1]]), undefined, 'helper', 1, {
    gitRoot: repo.root,
    onAdmitted: () => { throw new Error('admitted expired inventory'); },
  });
  now += 5000;
  const result = await pending;
  strictEqual(result.state, 'unavailable');
  match(result.reason, /inventory.*specify.*merge/i);
});
