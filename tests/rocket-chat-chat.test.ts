// Integration check against the public Rocket.Chat and GitHub CLI fixtures. Populate them with `npm run fixture:fetch`.
import { fixtureCatalog, fixtureGitRoot } from './support/repository-fixtures.ts';
import { ok, strictEqual } from 'node:assert/strict';
import { afterEach, beforeEach, test } from 'node:test';
import { createApp } from '../src/server/app.ts';
import type { ChatAnswer } from '../src/server/chat/answer.ts';
import { openStore } from '../src/server/store/store.ts';

const gitRoot = fixtureGitRoot;
const saved = process.env.SIE_API_KEY;
beforeEach(() => delete process.env.SIE_API_KEY);
afterEach(() => {
  if (saved === undefined) delete process.env.SIE_API_KEY;
  else process.env.SIE_API_KEY = saved;
});

async function ask(context: { after: (fn: () => Promise<void> | void) => void }, repository: string, merge: number, question: string) {
  const store = openStore(':memory:', []);
  const app = createApp({ gitRoot, catalog: fixtureCatalog, graph: store.graph });
  context.after(async () => {
    await app.close();
    store.close();
  });
  const reply = await app.inject({ method: 'POST', url: '/api/chat', payload: { repository, merge, question } });
  strictEqual(reply.statusCode, 200);
  return reply.json() as ChatAnswer & { id: string };
}

test('Rocket.Chat #40991 answers the embedded-room question with cited source lines', async (context) => {
  const answer = await ask(context, 'RocketChat/Rocket.Chat', 40991, 'Does this apply to embedded rooms too, and what happens while the room data loads?');
  const symbols = answer.citations.map((citation) => citation.symbol);
  for (const name of ['RoomOpenerEmbedded', 'useOpenRoom', 'RoomProvider']) ok(symbols.includes(name), `${name} is cited: ${symbols.join(', ')}`);
  for (const sentence of answer.sentences) ok(sentence.citations.length > 0);
  const embedded = answer.citations.find((citation) => citation.symbol === 'RoomOpenerEmbedded')!;
  strictEqual(embedded.revision, answer.scope.revision);
  ok(embedded.impact?.dependent, 'the embedded opener lies on an impact path');
});

test('GitHub CLI #15238 no longer reports the Go caller inventory as unverified', async (context) => {
  const answer = await ask(context, 'cli/cli', 15238, 'Which Go callers use the changed review code?');
  ok(!answer.unverified.some((note) => note.includes('The Go caller inventory is unverified')), answer.unverified.join('|'));
  ok(answer.sentences.every((sentence) => sentence.citations.length > 0));
});
