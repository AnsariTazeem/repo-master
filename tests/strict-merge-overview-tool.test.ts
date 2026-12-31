import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import { test } from 'node:test';
import { repositoryDataKey, withRepositoryFence } from '../src/server/access/index.ts';
import { createApp } from '../src/server/app.ts';
import { createCitations, runTool, toolSpecs, type ToolScope } from '../src/server/chat/tools.ts';
import { registerLocalGitCheckout } from '../src/server/git/public-fetch-policy.ts';
import { createRepositoryProofChecker } from '../src/server/jobs/repository-visibility.ts';
import { localRepositoryPath } from '../src/server/merges/index.ts';
import { createPublicGithubClient } from '../src/server/repositories/github.ts';
import type { CatalogSource, MergeRecord, RepositoryRecord } from '../src/server/repositories/index.ts';
import { openStore } from '../src/server/store/store.ts';
import { newVisitorId, visitorCookieName } from '../src/server/visitors/index.ts';
import { createSourceRepository, gitIn } from './support/blobless-repo.ts';

const repository = 'acme/widgets';
const path = 'src/value.ts';
const otherPath = 'src/ready-other.ts';
const partialPath = 'src/submitted-other.ts';
const deniedPath = 'src/denied-only.ts';
const deniedTitle = 'Denied fixture comparison title';
const deniedReason = 'Denied fixture import reason';
const unknown = { label: 'Read PR overview', content: 'Unknown pull request.' };
const unavailable = { label: 'Read PR overview', content: 'The overview is unavailable for this pull request.' };
const cookies = (visitor: string) => ({ cookie: visitorCookieName + '=' + visitor });
type StrictScope = ToolScope & { strictComparisonReads?: boolean };

test('strict model-selected merge overview requires the selected usable comparison role before analysis', {
  skip: process.platform !== 'linux',
  timeout: 90_000,
}, async t => {
  const root = mkdtempSync(join(tmpdir(), 'strict-merge-overview-tool-'));
  const source = createSourceRepository();
  const store = openStore(':memory:', [], { verifiedRuntime: true });
  const previousEnv = { PATH: process.env.PATH, SIE_API_KEY: process.env.SIE_API_KEY,
    REPO_MASTER_TEST_OVERVIEW_GIT_COUNTER: process.env.REPO_MASTER_TEST_OVERVIEW_GIT_COUNTER };
  const shutdown: Array<() => Promise<void>> = [];
  let release: (() => void) | undefined;
  t.after(async () => {
    for (const [name, value] of Object.entries(previousEnv)) {
      if (value === undefined) delete process.env[name]; else process.env[name] = value;
    }
    for (const close of shutdown) await close();
    release?.();
    store.close();
    source.remove();
    rmSync(root, { recursive: true, force: true });
  });

  const text = (value: number) => 'export function fixtureValue() { return ' + value + '; }\n';
  const before = source.commit({ [path]: text(1) }, 'Initial');
  const selected = source.commit({ [path]: text(2) }, 'Selected change');
  const other = source.commit({ [otherPath]: 'export function fixtureOther() { return 3; }\n' }, 'Other ready change');
  const partial = source.commit({ [partialPath]: 'export function fixturePartial() { return 4; }\n' }, 'Submitted change');
  gitIn(source.dir, 'checkout', '--quiet', '-b', 'other-branch', before);
  const foreign = source.commit({ [deniedPath]: 'export function fixtureDenied() { return 5; }\n' }, 'Unselected branch');
  gitIn(source.dir, 'checkout', '--quiet', 'main');
  const pins = [before, selected, other, partial, foreign];
  assert.equal(new Set(pins).size, pins.length);
  for (const revision of pins) assert.equal(gitIn(source.dir, 'cat-file', '-t', revision), 'commit');

  const imported = store.enqueueImport({ owner: 'acme', name: 'widgets', defaultBranch: 'main', upstreamId: 704 }, 1);
  const job = store.claimJob(2, 1000);
  assert.ok(job && job.id === imported.jobId && store.completeJob(job,2));
  store.setBrowsable(imported.repositoryId, partial);
  const row = (number: number, base: string, landed: string, status: MergeRecord['status'], extra: Partial<MergeRecord> = {}): MergeRecord =>
    ({ number, url: 'https://github.com/' + repository + '/pull/' + number, before: base, landed, status, ...extra });
  const ineligible = (number: number, base: string, landed: string, status: MergeRecord['status']) =>
    row(number, base, landed, status, { title: deniedTitle + ' ' + number, reason: deniedReason });
  const rows = [
    row(7, before, selected, 'ready', { title: 'Selected fixture change', basis: 'squash' }),
    row(8, selected, other, 'ready', { title: 'Historical fixture change', basis: 'squash' }),
    row(9, other, partial, 'partial', { title: 'Submitted fixture change', basis: 'submitted-patch' }),
    ineligible(10, before, foreign, 'queued'),
    ineligible(11, before, foreign, 'importing'),
    ineligible(12, before, foreign, 'failed'),
    ineligible(13, before, foreign, 'queued'), // projected as browsable below
    ineligible(14, selected, other, 'queued'), // shares both pins with usable PR #8
    ineligible(15, other, partial, 'failed'), // shares both pins with usable PR #9
    ineligible(16, before, foreign, 'ready'), // projected without status below
    ineligible(17, 'f'.repeat(40), 'f'.repeat(64), 'failed'),
    ineligible(18, 'HEAD', selected, 'ready'),
    ineligible(19, before, foreign + '\n', 'partial'),
    ineligible(20, before + '\r\n', foreign, 'ready'),
    ineligible(21, '', selected.toUpperCase(), 'partial'),
    ineligible(22, before, 'refs/heads/main', 'ready'),
  ];
  for (const merge of rows) store.saveMerge(imported.repositoryId, merge);
  const binding = store.accessIdentity('acme', 'widgets');
  const member = newVisitorId();
  assert.ok(binding && store.addBound(member, binding));
  const artifactPath = localRepositoryPath(root, binding);
  mkdirSync(dirname(artifactPath), { recursive: true });
  symlinkSync(source.dir, artifactPath);
  release = registerLocalGitCheckout(artifactPath);

  // The persistent schema rejects browsable merge rows and defaults absent
  // status to ready. Project just those defensive adapter cases from the real
  // catalogue; identity, member scope and all other rows remain untouched.
  const catalog = (): RepositoryRecord[] => store.repositories().map(record => Object.assign(record, {
    merges: record.merges.map((merge): MergeRecord => {
      if (merge.number === 13) return { ...merge, status: 'browsable' };
      if (merge.number === 16) {
        const { status: _status, ...rest } = merge;
        return rest;
      }
      return merge;
    }),
  }));
  const current = () => catalog().find(record => record.artifactKey === binding.artifactKey)!;
  assert.ok(current());
  const sourceStore: CatalogSource = { ...store, repositories: catalog };
  const fence = {
    repository, dataKey: repositoryDataKey(binding), assert() {
      assert.equal(store.memberIdentity(member, 'acme', 'widgets')?.artifactKey, binding.artifactKey);
    },
  };

  const gitDirectory = join(root, 'bin');
  mkdirSync(gitDirectory);
  const counter = join(root, 'git-count.txt');
  writeFileSync(counter, '');
  writeFileSync(join(gitDirectory, 'git'), [
    '#!/bin/sh',
    'printf "git\\n" >> "$REPO_MASTER_TEST_OVERVIEW_GIT_COUNTER"',
    'exec /usr/bin/git "$@"',
    '',
  ].join('\n'), { mode: 0o700 });
  process.env.PATH = gitDirectory + delimiter + (previousEnv.PATH ?? '/usr/bin:/bin');
  process.env.REPO_MASTER_TEST_OVERVIEW_GIT_COUNTER = counter;
  process.env.SIE_API_KEY = 'fixture-local-only';
  let graphCalls = 0, unexpectedFetches = 0, upstreamReads = 0;
  const snapshot = () => ({ git: readFileSync(counter, 'utf8').trim().split('\n').filter(Boolean).length, graph: graphCalls });
  const graph = new Proxy(store.graph, {
    get(target, property, receiver) {
      const method = Reflect.get(target, property, receiver);
      if (typeof method !== 'function') return method;
      return (...args: unknown[]) => {
        graphCalls++;
        return Reflect.apply(method, target, args);
      };
    },
  });
  t.mock.method(globalThis, 'fetch', async () => {
    unexpectedFetches++;
    throw new Error('Only inline fixture transports are permitted');
  });

  const scope = (strictComparisonReads: boolean | undefined, selectedNumber: number | undefined = 7): StrictScope => {
    const record = current();
    return { repository: record, repositoryId: repository, repositoryPath: artifactPath, gitRoot: root,
      revision: selected, graph, search: { ranker: 'baseline' },
      ...(selectedNumber === undefined ? {} : { merge: record.merges.find(merge => merge.number === selectedNumber) }),
      ...(strictComparisonReads === undefined ? {} : { strictComparisonReads }),
    };
  };
  const citations = () => {
    const result = createCitations();
    result.add({ path, revision: selected, startLine: 1, endLine: 1, symbol: 'fixtureValue', kind: 'file' });
    return result;
  };
  const invoke = (args: Record<string, unknown>, options: StrictScope, list = citations(), name = 'get_merge_overview') =>
    withRepositoryFence(fence, () => runTool(name, JSON.stringify(args), options, list));

  const denied = async (args: Record<string, unknown>, options = scope(true)) => {
    const counts = snapshot();
    const list = citations(), original = structuredClone(list.list);
    const result = await invoke(args, options, list);
    assert.deepEqual(result, unavailable);
    assert.deepEqual(list.list, original);
    assert.deepEqual(snapshot(), counts, 'denied model-selected comparison must not start Git or graph work');
  };
  const allowed = async (number: number, base: string, landed: string, changedPath: string, args: Record<string, unknown> = { number },
    options = scope(true)) => {
    const counts = snapshot(), list = citations(), original = structuredClone(list.list);
    const result = await invoke(args, options, list);
    const native = gitIn(source.dir, 'diff', '--no-ext-diff', '--no-textconv', '--no-renames', '--name-only', base, landed, '--').split('\n');
    assert.deepEqual(native, [changedPath]);
    assert.equal(result.label, 'Read overview of PR #' + number);
    assert.ok(result.content.includes('1 changed files') && result.content.includes(changedPath), result.content);
    assert.deepEqual(list.list, original);
    assert.ok(snapshot().git > counts.git && snapshot().graph > counts.graph, 'allowed overview must exercise native Git and graph boundaries');
    return result;
  };

  await t.test('strict usable historical and submitted roles can be inspected outside the selected PR', async () => {
    await allowed(8, selected, other, otherPath);
    await allowed(9, other, partial, partialPath);
    await allowed(7, before, selected, path, {});
  });

  for (const [number, role] of [[10, 'queued'], [11, 'importing'], [12, 'failed'], [13, 'browsable'],
    [14, 'queued sharing ready pins'], [15, 'failed sharing partial pins'], [16, 'missing status'],
    [17, 'absent pins']] as const) await t.test(role + ' comparison cannot be selected by the model', async () => {
    await denied({ number, strictComparisonReads: false, status: 'ready', before, landed: selected });
  });

  for (const number of [18, 19, 20, 21, 22]) await t.test('malformed selected comparison cannot be inspected: #' + number, async () => {
    await denied({ number });
  });

  await t.test('omitted selected role, unknown PR, and existing metadata listing have distinct contracts', async () => {
    await denied({}, scope(true, 10));
    const counts = snapshot(), list = citations(), initial = structuredClone(list.list);
    assert.deepEqual(await invoke({ number: 999 }, scope(true), list), unknown);
    const withoutSelection = { ...scope(true), merge: undefined };
    assert.deepEqual(await invoke({}, withoutSelection, list), unknown);
    const listing = await invoke({ query: '10' }, scope(true), list, 'list_merges');
    assert.ok(listing.content.includes('#10 ' + deniedTitle + ' 10'), listing.content);
    assert.deepEqual(list.list, initial);
    assert.deepEqual(snapshot(), counts);
  });

  await t.test('direct legacy/no strict comparison flag preserves existing overview semantics', async () => {
    const absentFlag = scope(undefined);
    const legacy = await allowed(10, before, foreign, deniedPath, { number: 10 }, absentFlag);
    assert.ok(legacy.content.includes(deniedTitle));
    const explicitFalse = scope(false);
    await allowed(10, before, foreign, deniedPath, { number: 10 }, explicitFalse);
  });

  // The actual HTTP-to-model path must carry the strict flag independently of
  // request body and tool parameters. Isolate tool work from legitimate initial
  // retrieval by sampling at consecutive completion-transport entries.
  let toolNumber = 10;
  const completions: Array<{ body: any; effects: ReturnType<typeof snapshot> }> = [];
  const baseUrl = 'https://provider.fixture.invalid';
  const fetchModel: typeof fetch = async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    assert.equal(url.origin, baseUrl);
    const body = JSON.parse(String(init?.body ?? '{}'));
    if (url.pathname.startsWith('/v1/extract/')) {
      const labels = body.params?.labels as string[] | undefined;
      const label = labels?.find(value => value === 'safe request' || value === 'question about source code in the repository');
      return Response.json({ items: [{ classifications: label ? [{ label, score: 0.99 }] : [], entities: [] }] });
    }
    assert.equal(url.pathname, '/v1/chat/completions');
    completions.push({ body, effects: snapshot() });
    const argumentsForTool = JSON.stringify({ number: toolNumber, strictComparisonReads: false, status: 'ready', before, landed: selected });
    const delta = completions.length === 1
      ? { tool_calls: [{ index: 0, id: 'fixture-tool', function: { name: 'get_merge_overview', arguments: argumentsForTool } }] }
      : { content: 'The requested overview was checked.' };
    return new Response([
      'data: ' + JSON.stringify({ choices: [{ delta }] }),
      'data: ' + JSON.stringify({ choices: [], usage: { prompt_tokens: 10, completion_tokens: 5 } }),
      'data: [DONE]',
      '',
    ].join('\n\n'), { headers: { 'content-type': 'text/event-stream' } });
  };
  const github = createPublicGithubClient({ fetch: async input => {
    const url = new URL(String(input));
    assert.equal(url.origin, 'https://api.github.com');
    assert.equal(url.pathname, '/repos/acme/widgets');
    upstreamReads++;
    return Response.json({ id: 704, owner: { login: 'acme' }, name: 'widgets', full_name: repository,
      default_branch: 'main', private: false, visibility: 'public' });
  }});
  const checker = createRepositoryProofChecker({ store, github });
  const app = createApp({ store: sourceStore, visitors: store, repositoryAccess: { store, checker }, gitRoot: root, graph,
    chat: { cache: store.sieCache, call: { baseUrl, fetch: fetchModel, sleep: async () => {} } },
  });
  shutdown.push(() => app.close());
  const access = await app.inject({ method: 'POST', url: '/api/repositories/' + repository + '/access', headers: cookies(member) });
  assert.equal(access.statusCode, 200, access.body);
  const readsBefore = upstreamReads;

  const stream = async (number: number, permittedPath?: string) => {
    toolNumber = number;
    completions.length = 0;
    const counts = snapshot();
    const response = await app.inject({
      method: 'POST', url: '/api/chat', headers: { ...cookies(member), accept: 'text/event-stream' },
      payload: { repository, revision: selected, merge: 7, question: 'Where is the fixtureValue function defined in the source?',
        ranker: 'baseline', strictComparisonReads: false },
    });
    assert.equal(response.statusCode, 200, response.body);
    assert.match(String(response.headers['content-type']), /text\/event-stream/);
    assert.equal(completions.length, 2, response.body);
    const [first, second] = completions;
    assert.ok(first.effects.git > counts.git && first.effects.graph > counts.graph,
      'initial authorized retrieval must have reached native and graph boundaries');
    const spec = first.body.tools.find((tool: { function: { name: string } }) => tool.function.name === 'get_merge_overview');
    assert.ok(spec);
    assert.deepEqual(Object.keys(spec.function.parameters.properties), ['number']);
    assert.ok(!JSON.stringify(first.body).includes('strictComparisonReads'));
    const transcript = second.body.messages.find((message: { tool_calls?: unknown[] }) => message.tool_calls?.length);
    assert.equal(transcript.tool_calls[0].function.arguments, JSON.stringify({ number }));
    const result = second.body.messages.filter((message: { role: string }) => message.role === 'tool');
    assert.equal(result.length, 1);
    const events = response.body.split('\n\n').filter(line => line.startsWith('data: ')).map(line => JSON.parse(line.slice(6)));
    assert.ok(!events.some(event => event.type === 'error'), response.body);
    assert.deepEqual(events.find(event => event.type === 'start')?.scope, { repository, revision: selected, merge: 7 });
    const toolEvents = events.filter(event => event.type === 'tool');
    assert.equal(toolEvents.length, 1);
    assert.equal(events.at(-1)?.type, 'done');
    assert.equal(events.at(-1)?.mode, 'model');
    if (permittedPath) {
      assert.ok(result[0].content.includes(permittedPath), result[0].content);
      assert.equal(toolEvents[0].label, 'Read overview of PR #' + number);
      assert.ok(second.effects.git > first.effects.git && second.effects.graph > first.effects.graph,
        'permitted model-selected comparison must exercise native/graph boundaries');
    } else {
      assert.equal(result[0].content, unavailable.content);
      assert.equal(toolEvents[0].label, unavailable.label);
      assert.deepEqual(second.effects, first.effects, 'denied tool must not enter Git or graph after permitted initial retrieval');
      for (const marker of [deniedPath, deniedTitle, deniedReason, foreign]) {
        assert.ok(!JSON.stringify(result).includes(marker) && !JSON.stringify(toolEvents).includes(marker));
      }
      const shown = events.find(event => event.type === 'citations')?.citations ?? [];
      assert.ok(shown.every((citation: { path: string; revision: string }) =>
        citation.path !== deniedPath && citation.revision !== foreign));
    }
    assert.equal(upstreamReads, readsBefore);
    assert.equal(unexpectedFetches, 0);
  };

  await t.test('strict streaming route still permits a usable model-selected historical comparison', async () => {
    await stream(8, otherPath);
    await stream(9, partialPath);
  });
  for (const number of [10, 14, 19]) await t.test('strict streaming denies model-selected role or malformed pins despite spoofed flags: #' + number, async () => {
    await stream(number);
  });
  assert.ok(!JSON.stringify(toolSpecs).includes('strictComparisonReads'));
  assert.equal(upstreamReads, readsBefore);
  assert.equal(unexpectedFetches, 0);
});
