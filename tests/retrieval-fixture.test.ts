// Checks the labeled retrieval questions against the pinned public fixtures. Populate them with `npm run fixture:fetch`.
import { deepStrictEqual, ok, strictEqual } from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { test } from 'node:test';
import { createApp } from '../src/server/app.ts';
import { readSourceRange } from '../src/server/git/source-range.ts';
import { defaultCatalog } from '../src/server/repositories/catalog.ts';
import { localRepositoryPath } from '../src/server/merges/inventory.ts';
import { covers, scoreQuestion, summarize, type RetrievalFixture } from '../src/server/retrieval/fixture-eval.ts';
import type { RetrievalResult } from '../src/server/retrieval/retrieve.ts';
import { openStore } from '../src/server/store/store.ts';

const gitRoot = resolve(process.env.REPO_MASTER_GIT_ROOT ?? '.cache/git');
const fixture = JSON.parse(readFileSync('tests/fixtures/retrieval-questions.json', 'utf8')) as RetrievalFixture;

test('labeled questions cover the three reference merges and refer to known spans', () => {
  deepStrictEqual(fixture.merges.map((merge) => merge.merge).sort(), [15238, 40991, 43647]);
  const spanIds = new Set(fixture.spans.map((span) => `${span.merge}:${span.id}`));
  strictEqual(spanIds.size, fixture.spans.length);
  for (const merge of fixture.merges) {
    const record = defaultCatalog.flatMap((repository) => repository.merges).find((candidate) => candidate.number === merge.merge);
    strictEqual(record?.landed, merge.landed);
    ok(fixture.questions.some((question) => question.merge === merge.merge));
  }
  for (const question of fixture.questions) {
    ok(question.question.trim() && question.required.length > 0);
    for (const id of question.required) ok(spanIds.has(`${question.merge}:${id}`), `${question.id} requires ${id}`);
  }
});

test('every labeled span matches the pinned source', async () => {
  for (const span of fixture.spans) {
    const merge = fixture.merges.find((candidate) => candidate.merge === span.merge)!;
    const [owner, name] = span.repository.split('/');
    const lines = await readSourceRange(localRepositoryPath(gitRoot, { owner, name }), merge.landed, span.path, span.startLine, span.endLine);
    ok(lines.state === 'ok', `${span.id}: ${lines.state === 'ok' ? '' : lines.error}`);
    ok(lines.lines.length === span.endLine - span.startLine + 1 && lines.lines.map((line) => line.text).join('\n').includes(span.anchor), `${span.id} anchor is on the labeled lines`);
  }
});

test('recall@3 counts a required span only when a top-3 excerpt holds at least half of its lines', () => {
  const span = { id: 's', merge: 1, repository: 'a/b', path: 'x.ts', startLine: 10, endLine: 15, anchor: '' };
  const one = { ...fixture, merges: [{ repository: 'a/b', merge: 1, landed: 'c'.repeat(40) }], spans: [span], questions: [{ id: 'q', merge: 1, question: 'q', required: ['s'] }] };
  const item = (id: string, startLine: number, endLine: number, commit = 'c'.repeat(40), path = 'x.ts') => ({ id, repository: 'a/b', commit, path, startLine, endLine });
  ok(covers(item('1', 13, 20), span, 'c'.repeat(40)));
  ok(!covers(item('1', 14, 20), span, 'c'.repeat(40)));
  ok(!covers(item('1', 10, 15, 'd'.repeat(40)), span, 'c'.repeat(40)));
  strictEqual(scoreQuestion(one.questions[0], [item('1', 1, 2), item('2', 3, 4), item('3', 5, 6), item('4', 10, 15)], one).recallAt3, 0);
  strictEqual(scoreQuestion(one.questions[0], [item('1', 1, 2), item('2', 3, 4), item('3', 8, 13)], one).recallAt3, 1);
  strictEqual(summarize([{ id: 'a', question: '', required: 2, found: ['x'], missed: ['y'], recallAt3: 0.5, top: [] }]).microRecallAt3, 0.5);
});

test('Rocket.Chat #40991 retrieval returns the retry change and its embedded dependents from the pinned revisions', async (context) => {
  const store = openStore(':memory:');
  const app = createApp({ gitRoot, store, graph: store.graph });
  context.after(async () => {
    await app.close();
    store.close();
  });
  const post = async () =>
    (await app.inject({ method: 'POST', url: '/api/retrieve', payload: { repository: 'RocketChat/Rocket.Chat', merge: 40991, question: 'Where does RoomRoute choose the embedded opener, and what does useOpenRoom retry?', limit: 10, ranker: 'baseline' } })).json() as RetrievalResult;
  const result = await post();
  strictEqual(result.state, 'available');
  if (result.state !== 'available') return;

  const merge = defaultCatalog[0].merges[0];
  ok(result.evidence.every((item) => item.commit === merge.before || item.commit === merge.landed));
  strictEqual(new Set(result.evidence.map((item) => item.id)).size, result.evidence.length);
  const paths = result.evidence.slice(0, 5).map((item) => item.path);
  ok(paths.some((path) => path.endsWith('/RoomRoute.tsx')), paths.join(', '));
  ok(paths.some((path) => path.endsWith('/useOpenRoom.ts')), paths.join(', '));
  deepStrictEqual(await post(), result);
});
