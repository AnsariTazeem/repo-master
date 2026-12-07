import { deepStrictEqual, ok, strictEqual } from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, test, type TestContext } from 'node:test';
import { answerQuestion } from '../src/server/chat/answer.ts';
import { readSourceRange } from '../src/server/git/source-range.ts';
import { buildImpactReport } from '../src/server/impact/report.ts';
import { openStore } from '../src/server/store/store.ts';

const util = 'export function loadRoom() {\n  return 1;\n}\n\nexport function other() {\n  return 2;\n}\n';
const files: Record<string, string> = {
  'lib/util.ts': util,
  'ui/RoomView.tsx': "import { loadRoom } from '../lib/util';\nexport function RoomView() {\n  return loadRoom();\n}\n",
  'cmd/main.go': 'package main\n\nfunc Run() int {\n  return 1\n}\n',
};
const saved = process.env.SIE_API_KEY;
beforeEach(() => delete process.env.SIE_API_KEY);
afterEach(() => {
  if (saved === undefined) delete process.env.SIE_API_KEY;
  else process.env.SIE_API_KEY = saved;
});

async function setup(context: TestContext) {
  const root = mkdtempSync(join(tmpdir(), 'repo-master-chat-'));
  context.after(() => rmSync(root, { recursive: true, force: true }));
  const dir = join(root, 'acme', 'app.git');
  mkdirSync(dir, { recursive: true });
  const git = (...args: string[]) =>
    execFileSync('git', ['-c', 'commit.gpgsign=false', '-C', dir, ...args], { encoding: 'utf8', env: { ...process.env, GIT_CONFIG_COUNT: '0' } }).trim();
  git('init', '-q');
  const commit = (next: Record<string, string>) => {
    for (const [path, content] of Object.entries(next)) {
      mkdirSync(dirname(join(dir, path)), { recursive: true });
      writeFileSync(join(dir, path), content);
    }
    git('add', '-A');
    git('commit', '-q', '-m', 'change');
    return git('rev-parse', 'HEAD');
  };
  const before = commit(files);
  const landed = commit({ 'lib/util.ts': util.replace('return 1;', 'return 11;'), 'cmd/main.go': files['cmd/main.go'].replace('return 1', 'return 2') });
  // A later commit moves the same lines, so a citation must keep pointing at the pinned revision.
  const later = commit({ 'lib/util.ts': `// header\n// header\n${util}` });
  const store = openStore(':memory:', []);
  context.after(() => store.close());
  const merge = { number: 7, url: 'https://github.com/acme/app/pull/7', before, landed };
  const impact = await buildImpactReport({ owner: 'acme', name: 'app', defaultBranch: 'main', merges: [merge] }, merge, { gitRoot: root, graph: store.graph });
  const ask = (question: string, extra: object = {}) =>
    answerQuestion({ graph: store.graph, repository: 'acme/app', repositoryPath: dir, question, revision: landed, merge: 7, before, impact, ...extra });
  return { dir, before, landed, later, ask };
}

test('every sentence carries citations that resolve to the pinned revision', async (context) => {
  const { ask, landed, dir } = await setup(context);
  const answer = await ask('What depends on loadRoom?');
  ok(answer.sentences.length > 0);
  const names = answer.citations.map((citation) => citation.symbol);
  ok(names.includes('loadRoom') && names.includes('RoomView'), names.join(','));
  for (const sentence of answer.sentences) {
    ok(sentence.citations.length > 0);
    for (const id of sentence.citations) ok(sentence.text.includes(`[${id}]`));
    ok(!/\[\d+\]\s*[^\[\s]/.test(sentence.text), 'citation markers end the sentence');
  }
  for (const citation of answer.citations) {
    strictEqual(citation.revision, landed);
    strictEqual(citation.shortRevision, landed.slice(0, 7));
    const source = await readSourceRange(dir, citation.revision, citation.path, citation.startLine, citation.endLine);
    strictEqual(source.state, 'ok');
    if (source.state === 'ok' && citation.kind !== 'file') ok(source.lines.some((line) => line.text.includes(citation.symbol)), `${citation.symbol} is on the cited lines`);
  }
  const loadRoom = answer.citations.find((citation) => citation.symbol === 'loadRoom')!;
  const view = answer.citations.find((citation) => citation.symbol === 'RoomView')!;
  deepStrictEqual(loadRoom.impact, { endpoint: 'symbol:lib/util.ts#loadRoom' });
  deepStrictEqual(view.impact, { endpoint: 'symbol:lib/util.ts#loadRoom', dependent: 'symbol:ui/RoomView.tsx#RoomView' });
  ok(answer.sentences.every((sentence) => /[\w/]+\.(?:tsx?|go)/.test(sentence.text)));
});

test('citations stay on the pinned revision after later commits move the lines', async (context) => {
  const { ask, later, landed } = await setup(context);
  const answer = await ask('What does loadRoom return?', { revision: landed });
  const cited = answer.citations.find((citation) => citation.symbol === 'loadRoom')!;
  strictEqual(cited.startLine, 1);
  ok(cited.revision !== later);
});

test('an unindexed language is reported as unverified instead of claimed', async (context) => {
  const { ask } = await setup(context);
  const answer = await ask('Which callers use Run in main.go?');
  ok(answer.unverified.some((note) => note.startsWith('The Go caller inventory is unverified')), answer.unverified.join('|'));
  ok(answer.citations.some((citation) => citation.path === 'cmd/main.go'));
  ok(answer.sentences.some((sentence) => sentence.text.includes('symbol-level analysis is unavailable')));
});

test('a selected file limits the evidence and says so', async (context) => {
  const { ask } = await setup(context);
  const answer = await ask('What changed?', { path: 'ui/RoomView.tsx' });
  ok(answer.citations.every((citation) => citation.path === 'ui/RoomView.tsx'));
  ok(answer.unverified.some((note) => note.includes('Only ui/RoomView.tsx was searched')));
  const none = await ask('What changed?', { path: 'missing.ts' });
  strictEqual(none.sentences.length, 0);
  ok(none.unverified.some((note) => note.includes('No evidence was found in missing.ts')));
});

test('an unavailable ranker is reported and the answer still cites evidence', async (context) => {
  const { ask } = await setup(context);
  const answer = await ask('What depends on loadRoom?', { ranker: 'sie' });
  strictEqual(answer.ranker.status, 'unavailable');
  ok(answer.unverified.some((note) => note.includes('ranker was unavailable')));
  ok(answer.citations.length > 0);
});

test('a question with no matching evidence gets no uncited claims', async (context) => {
  const { ask } = await setup(context);
  const answer = await ask('zzzz qqqq', { path: 'nothing/here.ts' });
  deepStrictEqual(answer.sentences, []);
  deepStrictEqual(answer.citations, []);
  ok(answer.unverified.length > 0);
});
