import { deepStrictEqual, ok, strictEqual } from 'node:assert/strict';
import { test } from 'node:test';
import { answerQuestion, isGreeting } from '../src/server/chat/answer.ts';

test('bare greetings and thanks are recognised, questions about code are not', () => {
  for (const text of ['hi', 'Hi!', ' hello. ', 'thanks', 'Good morning']) ok(isGreeting(text), text);
  for (const text of ['hi, what does useOpenRoom do?', 'what changed', 'hello world function']) ok(!isGreeting(text), text);
});

test('a greeting gets one short reply without searching or citing', async () => {
  const answer = await answerQuestion({ repository: 'acme/app', question: 'hi', revision: 'a'.repeat(40) });
  strictEqual(answer.sentences.length, 1);
  ok(answer.sentences[0].text.length < 140);
  deepStrictEqual(answer.citations, []);
  deepStrictEqual(answer.unverified, []);
  strictEqual(answer.candidates.retrieved, 0);
});
