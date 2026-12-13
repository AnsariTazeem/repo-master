import { createServer, type IncomingMessage, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';

export interface ScriptedReply {
  text?: string;
  toolCalls?: { name: string; arguments: object }[];
}

export interface FakeModel {
  url: string;
  /** Chat completion request bodies, in order. */
  chats: { body: any; authorization?: string }[];
  /** Extract requests: model and text. */
  extracts: { model: string; text: string }[];
  /** Replies for the next chat requests; the last one repeats when the list runs out. */
  script: ScriptedReply[];
  mode: 'ok' | 'down' | 'limit-once' | 'cut' | 'cut-after-usage';
  /** Classification rows returned for an extract call; return undefined for a server error. */
  extract: (model: string, text: string) => object | undefined;
  close(): Promise<void>;
}

const readJson = async (request: IncomingMessage) => {
  const chunks: Buffer[] = [];
  for await (const chunk of request) chunks.push(chunk as Buffer);
  return JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
};

/** A local stand-in for chat completions and the small classification models. Nothing leaves the machine. */
export async function startFakeModel(): Promise<FakeModel> {
  const state = {
    mode: 'ok' as FakeModel['mode'],
    script: [{ text: 'Done.' }] as ScriptedReply[],
    extract: ((model: string) => (model.includes('guard') ? { items: [{ classifications: [{ label: 'safe request', score: 0.95 }] }] } : { items: [{ classifications: [], entities: [] }] })) as FakeModel['extract'],
  };
  const chats: FakeModel['chats'] = [];
  const extracts: FakeModel['extracts'] = [];
  const server: Server = createServer(async (request, response) => {
    const body = await readJson(request);
    const url = request.url ?? '';
    if (url.startsWith('/v1/extract/')) {
      const model = decodeURIComponent(url.slice('/v1/extract/'.length));
      const text = body.items?.[0]?.text ?? '';
      extracts.push({ model, text });
      const reply = state.extract(model, text);
      response.writeHead(reply ? 200 : 500, { 'content-type': 'application/json' });
      return void response.end(JSON.stringify(reply ?? { error: 'failed' }));
    }
    if (url.startsWith('/v1/score/')) {
      response.writeHead(200, { 'content-type': 'application/json' });
      return void response.end(JSON.stringify({ scores: (body.items as { id: string }[]).map(({ id }, rank) => ({ item_id: id, score: 1 / (rank + 1), rank })) }));
    }
    chats.push({ body, authorization: request.headers.authorization });
    if (state.mode === 'down') {
      response.writeHead(503, { 'retry-after': '0' });
      return void response.end('{}');
    }
    if (state.mode === 'limit-once') {
      state.mode = 'ok';
      response.writeHead(429, { 'retry-after': '1' });
      return void response.end('{}');
    }
    const step = state.script[Math.min(chats.length - 1, state.script.length - 1)] ?? { text: '' };
    response.writeHead(200, { 'content-type': 'text/event-stream' });
    const send = (payload: object) => response.write(`data: ${JSON.stringify(payload)}\n\n`);
    if (step.text) {
      const third = Math.ceil(step.text.length / 3);
      for (let at = 0; at < step.text.length; at += third) send({ choices: [{ delta: { content: step.text.slice(at, at + third) } }] });
    }
    (step.toolCalls ?? []).forEach((call, index) => {
      const args = JSON.stringify(call.arguments);
      send({ choices: [{ delta: { tool_calls: [{ index, id: `call-${chats.length}-${index}`, function: { name: call.name, arguments: args.slice(0, 5) } }] } }] });
      send({ choices: [{ delta: { tool_calls: [{ index, function: { arguments: args.slice(5) } }] } }] });
    });
    if (state.mode === 'cut') return void response.destroy();
    send({ choices: [], usage: { prompt_tokens: 1000, completion_tokens: 50 } });
    if (state.mode === 'cut-after-usage') return void setTimeout(() => response.destroy(), 20);
    response.write('data: [DONE]\n\n');
    response.end();
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}`,
    chats,
    extracts,
    get script() {
      return state.script;
    },
    set script(value) {
      state.script = value;
    },
    get mode() {
      return state.mode;
    },
    set mode(value) {
      state.mode = value;
    },
    get extract() {
      return state.extract;
    },
    set extract(value) {
      state.extract = value;
    },
    close: () => new Promise<void>((resolve) => (server.closeAllConnections(), server.close(() => resolve()))),
  };
}
