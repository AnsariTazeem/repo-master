import { deepStrictEqual, ok, strictEqual } from 'node:assert/strict';
import { test } from 'node:test';
import { parseEventStream } from '../src/client/api.ts';
import { applyEvent, historyFor, loadThread, saveThread, threadKey, type StorageLike, type ThreadMessage } from '../src/client/chat-thread.ts';
import { highlight } from '../src/client/highlight.ts';
import { parseInline, parseMarkdown } from '../src/client/markdown.ts';

test('reads headings, lists, tables, quotes and fenced code', () => {
  const blocks = parseMarkdown(
    ['## Title', '', 'Text with `code` and **bold**.', '', '- one', '  - nested', '- two', '', '1. first', '2. second', '', '| a | b |', '|---|---|', '| 1 | 2 |', '', '> quoted', '', '```ts', 'const a = 1;', '```'].join('\n'),
  );
  deepStrictEqual(blocks.map((block) => block.kind), ['heading', 'paragraph', 'list', 'list', 'table', 'quote', 'code']);
  const list = blocks[2] as Extract<(typeof blocks)[number], { kind: 'list' }>;
  strictEqual(list.items.length, 2);
  strictEqual(list.items[0].children.length, 1);
  strictEqual((blocks[3] as { ordered: boolean }).ordered, true);
  const table = blocks[4] as Extract<(typeof blocks)[number], { kind: 'table' }>;
  strictEqual(table.header.length, 2);
  strictEqual(table.rows.length, 1);
  deepStrictEqual(blocks[6], { kind: 'code', lang: 'ts', code: 'const a = 1;' });
});

test('keeps an unfinished code fence open while the answer streams', () => {
  const blocks = parseMarkdown('Intro\n\n```python\nprint(1)');
  deepStrictEqual(blocks.at(-1), { kind: 'code', lang: 'python', code: 'print(1)' });
});

test('reads inline code, emphasis, citations and only safe links', () => {
  const kinds = parseInline('Use `run()` [1] and *this* [docs](https://example.com) [bad](javascript:alert(1))').map((node) => node.kind);
  ok(kinds.includes('code') && kinds.includes('cite') && kinds.includes('em') && kinds.includes('link'));
  const links = parseInline('[bad](javascript:alert(1))');
  ok(!links.some((node) => node.kind === 'link'));
  strictEqual(parseInline('<script>x</script>')[0].kind, 'text');
});

test('colours keywords, strings, comments and numbers', () => {
  const tokens = highlight('const x = "a"; // note\nreturn 42;', 'ts');
  const kinds = new Set(tokens.map((token) => token.kind));
  for (const kind of ['keyword', 'string', 'comment', 'number']) ok(kinds.has(kind as never), kind);
  strictEqual(tokens.map((token) => token.text).join(''), 'const x = "a"; // note\nreturn 42;');
});

test('parses event streams across chunk boundaries', () => {
  const first = parseEventStream('data: {"type":"delta","text":"a"}\n\ndata: {"type":"del');
  strictEqual(first.events.length, 1);
  const second = parseEventStream(`${first.rest}ta","text":"b"}\n\n`);
  deepStrictEqual(second.events, [{ type: 'delta', text: 'b' }]);
});

const memory = (): StorageLike & { data: Map<string, string> } => {
  const data = new Map<string, string>();
  return { data, getItem: (key) => data.get(key) ?? null, setItem: (key, value) => void data.set(key, value), removeItem: (key) => void data.delete(key) };
};

test('keeps one thread per repository and pull request and clears it', () => {
  const storage = memory();
  const message: ThreadMessage = { id: 'a', role: 'user', text: 'hello', status: 'done' };
  saveThread(storage, threadKey('acme/app', 7), [message]);
  deepStrictEqual(loadThread(storage, threadKey('acme/app', 7)), [message]);
  deepStrictEqual(loadThread(storage, threadKey('acme/app', 8)), []);
  deepStrictEqual(loadThread(storage, threadKey('acme/app')), []);
  saveThread(storage, threadKey('acme/app', 7), []);
  strictEqual(storage.data.size, 0);
});

test('a damaged or interrupted thread loads safely', () => {
  const storage = memory();
  storage.setItem('k', '{not json');
  deepStrictEqual(loadThread(storage, 'k'), []);
  storage.setItem('k', JSON.stringify([{ id: 'a', role: 'assistant', text: 'x', status: 'streaming' }, { nope: true }]));
  strictEqual(loadThread(storage, 'k')[0].status, 'stopped');
});

test('sends the last 12 turns, each capped, and applies stream events', () => {
  const messages: ThreadMessage[] = Array.from({ length: 20 }, (_, at) => ({ id: String(at), role: at % 2 ? 'assistant' : 'user', text: 'w'.repeat(2000), status: 'done' }));
  const history = historyFor(messages);
  strictEqual(history.length, 12);
  ok(history.every((turn) => turn.content.length <= 600));
  let message: ThreadMessage = { id: 'x', role: 'assistant', text: '', status: 'streaming' };
  message = applyEvent(message, { type: 'tool', id: '1', label: 'Searched code for retry' });
  message = applyEvent(message, { type: 'delta', text: 'Hi' });
  message = applyEvent(message, { type: 'done', mode: 'model', unverified: [] });
  strictEqual(message.text, 'Hi');
  strictEqual(message.tools?.length, 1);
  strictEqual(message.status, 'done');
});
