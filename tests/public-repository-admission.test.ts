import { deepStrictEqual, match, strictEqual } from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createApp } from '../src/server/app.ts';
import { createImportService } from '../src/server/jobs/import-service.ts';
import { createGithubClient } from '../src/server/repositories/github.ts';
import { createRateBudget } from '../src/server/repositories/rate-budget.ts';
import { openStore } from '../src/server/store/store.ts';
import { createRevision } from './git-fixture.ts';
import { mockGithubFetch } from './support/mock-github.ts';

for (const failure of [429, 503] as const) {
  test(`unknown visibility (${failure}) does not add a cached repository; a later public check can admit it`, async t => {
    const revision = createRevision({ 'README.md': 'Sample repository.' });
    const gitRoot = mkdtempSync(join(tmpdir(), 'repository-admission-'));
    mkdirSync(join(gitRoot, 'acme'));
    symlinkSync(revision.dir, join(gitRoot, 'acme', 'widgets.git'));
    const store = openStore(':memory:', [{
      owner: 'acme', name: 'widgets', defaultBranch: 'main', headRevision: revision.commit,
      merges: [{ number: 7, url: 'https://github.com/acme/widgets/pull/7', before: revision.commit, landed: revision.commit, status: 'ready' }],
    }]);
    const intake = '/api/repositories';
    const root = intake + '/acme/widgets';
    const metadata = '/repos/acme/widgets';
    const fresh = '/repos/acme/uncached';
    const repository = { url: 'https://github.com/acme/widgets' };
    const publicReply = { owner: { login: 'acme' }, name: 'widgets', default_branch: 'main', private: false, visibility: 'public' };
    const replies: Record<string, unknown> = { [metadata]: publicReply };
    const { calls, fetch } = mockGithubFetch(replies);
    let time = Date.now();
    const now = () => time;
    const github = createGithubClient({ fetch, token: '', budget: createRateBudget({ now }) });
    const imports = createImportService({ store, github, now, importer: { kick() {} } });
    const app = createApp({ store, github, gitRoot, imports, visitors: store, limits: { importPerHour: 30 } });
    t.after(async () => { await app.close(); store.close(); rmSync(gitRoot, { recursive: true, force: true }); revision.remove(); });

    const visitor = async () => {
      const cookie = String((await app.inject(intake)).headers['set-cookie']).split(';')[0];
      return {
        get: (url: string) => app.inject({ method: 'GET', headers: { cookie }, url }),
        open: (payload: Record<string, unknown>) => app.inject({ method: 'POST', headers: { cookie }, url: intake, payload }),
      };
    };
    const [member, newcomer] = await Promise.all([visitor(), visitor()]);
    strictEqual((await member.open(repository)).statusCode, 202);
    const mapPath = root + '/map?revision=' + revision.commit;
    const memberMap = await member.get(mapPath);
    strictEqual(memberMap.statusCode, 200);

    const unavailable = { status: failure, body: { message: 'upstream error detail' },
      ...(failure === 429 ? { headers: { 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': String(Math.ceil(time / 1000) + 60) } } : {}) };
    replies[metadata] = replies[fresh] = unavailable;
    const start = calls.length;
    const denied = await newcomer.open(repository);
    strictEqual(denied.statusCode, failure);
    match(String(denied.headers['retry-after']), /^[1-9]\d*$/);
    deepStrictEqual(Object.keys(denied.json()), ['error']);
    const uncached = await newcomer.open({ url: 'https://github.com/acme/uncached' });
    strictEqual(uncached.statusCode, failure);
    deepStrictEqual(uncached.json(), denied.json());
    const target = await newcomer.open({ ...repository, pullNumber: 7 });
    strictEqual(target.statusCode, failure);
    deepStrictEqual(target.json(), denied.json());
    strictEqual(calls.slice(start).filter(call => call.url !== fresh && call.url !== metadata).length, 0);
    if (failure === 429) strictEqual(calls.length - start, 1, 'the shared rate budget suppresses upstream retries');

    deepStrictEqual((await newcomer.get(intake)).json().repositories, []);
    strictEqual(store.visitorCount(), 1);
    strictEqual(store.repositories().length, 1);
    strictEqual(store.claimJob(time + 120_000, 1000), undefined);
    for (const path of [mapPath, root + '/merges', root + '/source?revision=' + revision.commit + '&path=README.md']) {
      const hidden = await newcomer.get(path);
      strictEqual(hidden.statusCode, 404);
      deepStrictEqual(hidden.json(), (await newcomer.get(path.replace('/widgets/', '/uncached/'))).json());
    }
    const callsBeforeRead = calls.length;
    if (failure === 429) {
      strictEqual((await member.open(repository)).statusCode, 202, 'an existing member can reopen the held workspace');
      strictEqual((await member.open({ ...repository, branch: 'alternate' })).statusCode, 429, 'changing branches still requires verification');
    }
    strictEqual((await member.open({ ...repository, pullNumber: 7 })).statusCode, 202);
    const unchangedMap = await member.get(mapPath);
    strictEqual(unchangedMap.statusCode, 200);
    deepStrictEqual(unchangedMap.json(), memberMap.json());
    strictEqual(calls.length, callsBeforeRead, 'existing members can reopen the cached PR and map without upstream requests');

    time += 120_000;
    if (failure === 503) {
      // Nonpublic and absent have identical external behavior; malformed metadata remains retryable.
      for (const reply of [{ ...publicReply, private: true }, { ...publicReply, visibility: 'internal' }, { status: 404 }]) {
        replies[metadata] = reply;
        const notPublic = await newcomer.open(repository);
        strictEqual(notPublic.statusCode, 404);
        const absent = await newcomer.open({ url: 'https://github.com/acme/missing' });
        deepStrictEqual(notPublic.json(), absent.json());
      }
      replies[metadata] = { name: 'widgets', default_branch: 'main', owner: { login: 'acme' } };
      const incomplete = await newcomer.open(repository);
      strictEqual(incomplete.statusCode, 503);
      deepStrictEqual(incomplete.json(), denied.json());
      strictEqual(store.visitorCount(), 1);
      deepStrictEqual((await newcomer.get(intake)).json().repositories, []);
    }
    const callsBeforeRecovery = calls.length;
    replies[metadata] = publicReply;
    strictEqual((await newcomer.open({ ...repository, pullNumber: 7 })).statusCode, 202);
    deepStrictEqual(calls.slice(callsBeforeRecovery).map(c => c.url), [metadata]);
    const recovered = await newcomer.get(mapPath);
    strictEqual(recovered.statusCode, 200);
    deepStrictEqual(recovered.json(), memberMap.json());
  });
}
