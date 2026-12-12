import { createServer, type IncomingMessage, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';

/** Words that mean the same thing share one concept, so texts can match without sharing a word. */
export type Concepts = Record<string, string>;

export interface FakeSieCall {
  operation: string;
  model: string;
  texts: string[];
  authorization?: string;
  /** The parsed request body, for chat calls. */
  body?: Record<string, any>;
}

export interface FakeSie {
  url: string;
  calls: FakeSieCall[];
  /** Number of texts sent to the encode route so far. */
  encoded(): number;
  /** `down` answers 503 to every call; `limit-once` answers 429 with Retry-After to the next call only. */
  mode: 'ok' | 'down' | 'limit-once' | 'garbage';
  creditsPerCall: number;
  /** What the chat route answers with: an object sent as the JSON message, or raw text. Defaults to a valid overview. */
  chatContent: unknown;
  /** Tokens the chat reply reports. */
  chatTokens: { input: number; output: number };
  close(): Promise<void>;
}

const dims = 512;

/** An overview reply that cites the given paths. */
export const fakeOverview = (paths: string[] = ['src/a.ts']) => ({
  summary: 'Reworks how requests are sent.',
  facts: [
    { title: 'Retry added', line: 'Requests are retried once.', paths: [paths[0]] },
    { title: 'Timeout kept', line: 'The timeout is unchanged.', paths: [paths.at(-1)!] },
  ],
  risk: { level: 'medium', reasons: ['The request path changed.'] },
  downstream: ['Callers of the request function'],
});
const words = (text: string) => text.toLowerCase().match(/[a-z0-9]+/g) ?? [];
/** The concept of a word; words such as `constructor` must not pick up object prototype members. */
const conceptOf = (concepts: Concepts, word: string) => (Object.hasOwn(concepts, word) ? concepts[word] : word);
const hash = (word: string) => [...word].reduce((sum, char) => (sum * 31 + char.charCodeAt(0)) % 100_003, 7);

/** Deterministic dense and sparse vectors: dense dimensions follow concepts, sparse indices follow exact words. */
export function fakeVectors(text: string, concepts: Concepts) {
  const dense = new Array<number>(dims).fill(0);
  const sparse = new Map<number, number>();
  for (const word of words(text)) {
    dense[hash(conceptOf(concepts, word)) % dims] += 1;
    sparse.set(hash(word), (sparse.get(hash(word)) ?? 0) + 1);
  }
  return { dense, sparse: { indices: [...sparse.keys()], values: [...sparse.values()] } };
}

const readBody = async (request: IncomingMessage): Promise<any> => {
  const chunks: Buffer[] = [];
  for await (const chunk of request) chunks.push(chunk as Buffer);
  return JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
};

/** A local stand-in for the hosted embedding and score routes. Nothing leaves the machine. */
export async function startFakeSie(concepts: Concepts = {}): Promise<FakeSie> {
  const calls: FakeSieCall[] = [];
  const state = { mode: 'ok' as FakeSie['mode'], creditsPerCall: 0.5, chatContent: undefined as unknown, chatTokens: { input: 1500, output: 200 } };
  const server: Server = createServer(async (request, response) => {
    const chat = request.url === '/v1/chat/completions';
    const match = /^\/v1\/(encode|score)\/(.+)$/.exec(request.url ?? '');
    const body = await readBody(request);
    const texts = ((body.items ?? []) as Array<{ text: string }>).map((item) => item.text);
    calls.push(
      chat
        ? { operation: 'chat', model: String(body.model), texts: [], authorization: request.headers.authorization, body }
        : { operation: match?.[1] ?? '', model: decodeURIComponent(match?.[2] ?? ''), texts, authorization: request.headers.authorization },
    );
    const send = (status: number, payload: unknown, headers: Record<string, string> = {}) => {
      response.writeHead(status, { 'content-type': 'application/json', ...headers });
      response.end(JSON.stringify(payload));
    };
    if (state.mode === 'down') return send(503, { error: 'unavailable' }, { 'retry-after': '0' });
    if (state.mode === 'limit-once') {
      state.mode = 'ok';
      return send(429, { error: 'slow down' }, { 'retry-after': '2' });
    }
    if (state.mode === 'garbage') return send(200, { items: [{ dense: 'nope' }] });
    if (chat) {
      const content = state.chatContent ?? fakeOverview();
      return send(200, {
        choices: [{ message: { role: 'assistant', content: typeof content === 'string' ? content : JSON.stringify(content) } }],
        usage: { prompt_tokens: state.chatTokens.input, completion_tokens: state.chatTokens.output },
        credits_charged: state.creditsPerCall,
      });
    }
    if (match?.[1] === 'encode') {
      const items = ((body.items ?? []) as Array<{ id?: string; text: string }>).map((item, index) => {
        const vectors = fakeVectors(item.text, concepts);
        return { id: item.id ?? String(index), dense: { dims, values: vectors.dense }, sparse: vectors.sparse };
      });
      return send(200, { model: match[2], items, credits_charged: state.creditsPerCall });
    }
    // Score route: rank items by the words they share with the query.
    const query = new Set(words(body.query?.text ?? '').map((word) => conceptOf(concepts, word)));
    const scores = ((body.items ?? []) as Array<{ id?: string; text: string }>).map((item, index) => ({
      item_id: item.id,
      score: words(item.text).filter((word) => query.has(conceptOf(concepts, word))).length,
      rank: index,
    }));
    return send(200, { scores, credits_charged: state.creditsPerCall });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}`,
    calls,
    encoded: () => calls.filter((call) => call.operation === 'encode').reduce((sum, call) => sum + call.texts.length, 0),
    get mode() {
      return state.mode;
    },
    set mode(value) {
      state.mode = value;
    },
    get creditsPerCall() {
      return state.creditsPerCall;
    },
    set creditsPerCall(value) {
      state.creditsPerCall = value;
    },
    get chatContent() {
      return state.chatContent;
    },
    set chatContent(value) {
      state.chatContent = value;
    },
    get chatTokens() {
      return state.chatTokens;
    },
    set chatTokens(value) {
      state.chatTokens = value;
    },
    close: () => new Promise<void>((resolve) => (server.closeAllConnections(), server.close(() => resolve()))),
  };
}
