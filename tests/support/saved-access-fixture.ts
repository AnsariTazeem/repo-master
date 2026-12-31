import { deepStrictEqual, equal, ok } from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { DatabaseSync } from 'node:sqlite';
import type { TestContext } from 'node:test';
import { createApp, type AppOptions } from '../../src/server/app.ts';
import { createImportService } from '../../src/server/jobs/import-service.ts';
import { createImporter } from '../../src/server/jobs/importer.ts';
import { createRepositoryProofChecker } from '../../src/server/jobs/repository-visibility.ts';
import { createGithubClient, createPublicGithubClient } from '../../src/server/repositories/github.ts';
import { migrations, openStore } from '../../src/server/store/store.ts';
import { newVisitorId, visitorCookieName } from '../../src/server/visitors/index.ts';
import { createSourceRepository } from './blobless-repo.ts';
import { mockGithubFetch } from './mock-github.ts';

export const collection = '/api/repositories';
export const workspace = collection + '/acme/widgets';
export const access = workspace + '/access';
export const pull = workspace + '/merges/7';
export const repositoryUrl = 'https://github.com/acme/widgets';
export const expiredMarker = 'retained-only.ts';
export const oldText = 'retainedFixtureValue';
const upstream = '/repos/acme/widgets';
const listing = upstream + '/pulls?state=closed&base=main&sort=updated&direction=desc&per_page=10&page=1';
const known = { owner: { login: 'acme' }, name: 'widgets', full_name: 'acme/widgets', default_branch: 'main', visibility: 'public', private: false, id: 701 };
const ttlMs = 60_000;

/** A real migrated v23 database, separate local Git histories and a never-networked public authority. */
export async function savedAccessFixture(t: TestContext, options: { clientRoot?: string; chat?: AppOptions['chat']; beforeListen?: (app: ReturnType<typeof createApp>) => void } = {}) {
  const localFetch = globalThis.fetch;
  const unexpectedOrigins: string[] = [];
  t.mock.method(globalThis, 'fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    if (url.hostname !== '127.0.0.1' || url.protocol !== 'http:') {
      unexpectedOrigins.push(url.origin);
      throw new Error('Only the local fixture transport may use global fetch');
    }
    return localFetch(input, init);
  });
  t.after(() => deepStrictEqual(unexpectedOrigins, []));
  const root = mkdtempSync(join(tmpdir(), 'repo-master-saved-access-'));
  const old = createSourceRepository();
  const remote = createSourceRepository();
  const oldBefore = old.commit({ [expiredMarker]: 'export const ' + oldText + ' = 1;\n' }, 'Initial');
  const oldHead = old.commit({ [expiredMarker]: 'export const ' + oldText + ' = 2;\n' }, 'Previous change (#3)');
  const before = remote.commit({
    'src/value.ts': 'export function value() {\n  return 1;\n}\n',
    'src/main.ts': "import { value } from './value';\nexport const current = value();\n",
  }, 'Initial');
  const head = remote.commit({ 'src/value.ts': 'export function value() {\n  return 2;\n}\n' }, 'Improve current value (#7)');
  const gitRoot = join(root, 'git');
  mkdirSync(join(gitRoot, 'acme'), { recursive: true });
  symlinkSync(old.dir, join(gitRoot, 'acme', 'widgets.git'));
  const path = join(root, 'store.sqlite');
  const visitor = { owner: newVisitorId(), otherSaved: newVisitorId(), stranger: newVisitorId() };
  const cookie = (id: string) => visitorCookieName + '=' + id;
  const oldId = 41;
  const oldJob = 43;
  const database = new DatabaseSync(path);
  try {
    database.exec('PRAGMA foreign_keys=ON');
    for (const migration of migrations.slice(0, 23)) database.exec(migration);
    database.exec('PRAGMA user_version=23');
    database.prepare("INSERT INTO repositories(id,owner,name,default_branch,branch,status,head_revision) VALUES(?, 'acme','widgets','main','main','active',?)").run(oldId, oldHead);
    database.prepare("INSERT INTO merges(repository_id,number,url,before,landed,status,title) VALUES(?,3,?,?,?,'ready','Previous change')").run(oldId, repositoryUrl + '/pull/3', oldBefore, oldHead);
    for (const id of [visitor.owner, visitor.otherSaved]) {
      database.prepare('INSERT INTO visitors(id,created_at,active_at) VALUES(?,1,1)').run(id);
      database.prepare('INSERT INTO collection_entries(visitor_id,repository_id,added_at) VALUES(?,?,1)').run(id, oldId);
    }
    database.prepare("INSERT INTO import_jobs(id,repository_id,branch,merge_limit,status,max_attempts,run_after) VALUES(?,?,'main',10,'queued',3,0)").run(oldJob, oldId);
  } finally { database.close(); }

  const clock = { wall: Date.now(), tick: 0 };
  const advance = (ms: number = ttlMs + 1) => { clock.wall += ms; clock.tick += ms; };
  const now = () => clock.wall;
  const routes: Record<string, unknown> = {
    [upstream]: known,
    [upstream + '/branches/main']: { name: 'main', commit: { sha: head } },
    [upstream + '/branches/alternate']: { name: 'alternate', commit: { sha: head } },
    [listing]: [{ number: 7, title: 'Improve current value', merged_at: '2026-01-01T00:01:00Z', merge_commit_sha: head }],
    [upstream + '/pulls/7']: { html_url: repositoryUrl + '/pull/7', merged_at: '2026-01-01T00:01:00Z', commits: 1, merge_commit_sha: head, base: { sha: before, ref: 'main' }, head: { sha: head } },
    [upstream + '/pulls/8']: { html_url: repositoryUrl + '/pull/8', merged_at: '2026-01-01T00:02:00Z', commits: 1, merge_commit_sha: head, base: { sha: before, ref: 'main' }, head: { sha: head } },
    [upstream + '/commits/' + head]: { sha: head, parents: [{ sha: before }], commit: { message: 'Improve current value (#7)' } },
    [upstream + '/pulls/7/commits?per_page=100']: [{ sha: head, parents: [{ sha: before }], commit: { message: 'Improve current value (#7)' } }],
  };
  const anonymous = mockGithubFetch(routes);
  const standard = mockGithubFetch({});
  const github = createGithubClient({ token: '', fetch: standard.fetch });
  const publicGithub = createPublicGithubClient({ fetch: anonymous.fetch });
  const store = openStore(path, [], { verifiedRuntime: true });
  const checker = createRepositoryProofChecker({ store, github: publicGithub, now, monotonicNow: () => clock.tick, ttlMs, timeoutMs: 5_000, retryMs: 1 });
  let fetches = 0;
  const worker = createImporter({
    store, github, publicGithub, proof: checker, gitRoot, now, remoteUrl: (owner, name) => {
      equal(owner, 'acme'); equal(name, 'widgets'); fetches++;
      return remote.dir;
    },
  });
  const imports = createImportService({ store, github, publicGithub, visibility: checker, gitRoot, now, importer: { kick() {} } });
  const app = createApp({ store, visitors: store, gitRoot, graph: store.graph, viewCache: store.viewCache,
    github, imports, repositoryAccess: { store, checker }, clientRoot: options.clientRoot, chat: options.chat,
    limits: { importPerHour: 30 },
  });
  t.after(async () => {
    await app.close(); store.close(); old.remove(); remote.remove(); rmSync(root, { recursive: true, force: true });
  });
  options.beforeListen?.(app);
  const origin = await app.listen({ host: '127.0.0.1', port: 0 });
  const request = (id: string, url: string, init: RequestInit = {}) => {
    const headers = new Headers(init.headers);
    headers.set('cookie', cookie(id));
    return fetch(origin + url, { ...init, headers, signal: AbortSignal.timeout(15_000) });
  };
  const post = (id: string, url: string, body: object) => request(id, url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  const serve = (state: 'public' | 'unknown' | 'denied' | 'different') => {
    routes[upstream] = state === 'public' ? known : state === 'unknown' ? { status: 503 } : state === 'denied' ? { status: 404 } : { ...known, id: 702 };
  };
  const readRetention = () => {
    const raw = new DatabaseSync(path, { readOnly: true });
    try {
      return {
        old: raw.prepare('SELECT id,head_revision FROM repositories WHERE id=?').get(oldId),
        oldMerges: raw.prepare('SELECT number,before,landed FROM merges WHERE repository_id=? ORDER BY number').all(oldId),
        oldJob: raw.prepare('SELECT status,attempt_token FROM import_jobs WHERE id=?').get(oldJob),
        memberships: raw.prepare('SELECT visitor_id,repository_id FROM collection_entries WHERE repository_id=? ORDER BY visitor_id').all(oldId),
      };
    } finally { raw.close(); }
  };
  const importFresh = async () => {
    const accepted = await post(visitor.owner, collection, { url: repositoryUrl, reimport: true });
    equal(accepted.status, 202, await accepted.clone().text());
    ok(await worker.runOnce(), 'the ordinary import worker should process the new job');
    const binding = store.importIdentity('acme', 'widgets');
    ok(binding && !binding.blocked);
    const verified = await post(visitor.owner, access, {});
    equal(verified.status, 200, await verified.clone().text());
    return binding;
  };
  return { app, store, checker, worker, path, origin, head, before, oldHead, oldBefore, oldId, visitor, originCookie: cookie, github, publicGithub, gitRoot, sourceRemote: remote.dir, now, tick: () => clock.tick,
    request, post, readRetention, importFresh, advance, serve, anonymous, standard, fetches: () => fetches };
}
