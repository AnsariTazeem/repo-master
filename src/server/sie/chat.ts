// Chat completions on SIE Serverless (chat-completions API, streaming). The key goes only into the request header.
// Failures come back as `unavailable` with a reason that never holds the key, the reply body or user text.
import { assertProviderFence, currentRepositoryFence } from '../access/index.ts';
import { loadConfig } from '../config/index.ts';
import { StorageCapacityError } from '../capacity/index.ts';
import { streamingChatStorage,withProviderTransport } from './storage.ts';
import { credits, wait, type SieUsageSink } from './transport.ts';

export interface ChatToolCall {
  id: string;
  name: string;
  arguments: string;
}

export type ChatMessage =
  | { role: 'system' | 'user'; content: string }
  | { role: 'assistant'; content: string | null; tool_calls?: { id: string; type: 'function'; function: { name: string; arguments: string } }[] }
  | { role: 'tool'; tool_call_id: string; content: string };

export interface ChatToolSpec {
  type: 'function';
  function: { name: string; description: string; parameters: object };
}

export interface ChatRequest {
  messages: ChatMessage[];
  tools?: ChatToolSpec[];
  maxTokens?: number;
  model?: string;
  /** Receives visible answer text as it arrives. */
  onText?: (text: string) => void;
  signal?: AbortSignal;
}

export interface ChatCallOptions {
  baseUrl?: string;
  timeoutMs?: number;
  maxRetries?: number;
  fetch?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
  usage?: SieUsageSink;
  /** Receives the tokens each response reports. */
  tokens?: { add(input: number, output: number): void };
}

export type ChatResult =
  | { status: 'ok'; text: string; toolCalls: ChatToolCall[]; inputTokens: number; outputTokens: number }
  | { status: 'unavailable'; reason: string; text: string };

const retryStatuses = new Set([429, 503]);

/** Removes `<think>…</think>` spans from a stream of text pieces, including tags split across pieces. */
export function createThinkFilter() {
  return createTagFilter('<think>', '</think>');
}

function createTagFilter(open: string, close: string) {
  let inside = false;
  let held = '';
  let sawTag = false;
  const partial = (text: string, tag: string) => {
    for (let length = Math.min(tag.length - 1, text.length); length > 0; length -= 1) if (tag.startsWith(text.slice(-length))) return length;
    return 0;
  };
  return {
    get sawTag() { return sawTag; },
    push(piece: string): string {
      let text = held + piece;
      held = '';
      let out = '';
      for (;;) {
        const tag = inside ? close : open;
        const at = text.indexOf(tag);
        if (at >= 0) {
          sawTag = true;
          if (!inside) out += text.slice(0, at);
          text = text.slice(at + tag.length);
          inside = !inside;
          continue;
        }
        const keep = partial(text, tag);
        if (!inside) out += text.slice(0, text.length - keep);
        held = text.slice(text.length - keep);
        return out;
      }
    },
    flush(): string {
      const rest = inside ? '' : held;
      held = '';
      return rest;
    },
  };
}

interface Delta {
  content?: string | null;
  tool_calls?: { index?: number; id?: string; function?: { name?: string; arguments?: string } }[];
}

/** Sends one chat completion request and reads its streamed reply. */
export async function chatCompletion(request: ChatRequest, options: ChatCallOptions = {}): Promise<ChatResult> {
  assertProviderFence();
  if(!loadConfig().sie.apiKey)return {status:'unavailable',reason:'The language model is not configured',text:''};
  try{
    return await withProviderTransport(streamingChatStorage,guard=>reservedChat(request,options,guard));
  }catch(error){
    if(!(error instanceof StorageCapacityError))throw error;
    return {status:'unavailable',reason:error.message,text:''};
  }
}

async function reservedChat(request:ChatRequest,options:ChatCallOptions,guard:()=>void):Promise<ChatResult>{
  assertProviderFence();
  const { sie } = loadConfig();
  if (!sie.apiKey) return { status: 'unavailable', reason: 'The language model is not configured', text: '' };
  const model = request.model ?? sie.chatModel;
  const url = `${(options.baseUrl ?? sie.baseUrl).replace(/\/+$/, '')}/v1/chat/completions`;
  const timeoutMs = options.timeoutMs ?? 60_000;
  const maxRetries = options.maxRetries ?? 1;
  const send = options.fetch ?? fetch;
  const sleep = options.sleep ?? wait;
  const body = JSON.stringify({
    model,
    messages: request.messages,
    ...(request.tools?.length ? { tools: request.tools, tool_choice: 'auto' } : {}),
    max_tokens: request.maxTokens ?? sie.chatMaxTokens,
    temperature: 0.2,
    stream: true,
    stream_options: { include_usage: true },
  });
  const began = Date.now();
  const remaining = () => timeoutMs - (Date.now() - began);
  const filter = createThinkFilter();
  const toolMarkup = createTagFilter('<tool_call>', '</tool_call>');
  let text = '';
  let creditsCharged = 0;
  // Tokens the stream has reported so far; kept outside the attempt so a cut stream is still counted.
  let input = 0;
  let output = 0;
  let counted = false;
  let usageCounted = false;
  const finish = <T extends ChatResult>(result: T): T => {
    if (!usageCounted) {
      usageCounted = true;
      options.usage?.record({ model, operation: 'chat', latencyMs: Date.now() - began, creditsCharged, ok: result.status === 'ok' });
    }
    assertProviderFence();
    guard();
    return result;
  };
  const fail = (reason: string): ChatResult => finish({ status: 'unavailable', reason, text });

  for (let attempt = 0; ; attempt += 1) {
    assertProviderFence();
    guard();
    if (remaining() <= 0) return fail('The language model timed out');
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(new DOMException('timed out', 'TimeoutError')), remaining());
    const scopeSignal = currentRepositoryFence()?.signal;
    const signal = scopeSignal ? AbortSignal.any([controller.signal, scopeSignal]) : controller.signal;
    const onAbort = () => controller.abort(request.signal?.reason);
    request.signal?.addEventListener('abort', onAbort, { once: true });
    let reader:ReadableStreamDefaultReader<Uint8Array>|undefined,drained=false;
    try {
      if (request.signal?.aborted) return fail('The request was cancelled');
      const response = await send(url, {
        method: 'POST',
        redirect: 'error',
        headers: { 'Content-Type': 'application/json', Accept: 'text/event-stream, application/json', Authorization: `Bearer ${sie.apiKey}` },
        body,
        signal,
      });
      creditsCharged = credits(undefined, response.headers);
      assertProviderFence();
      if (retryStatuses.has(response.status)) {
        await response.body?.cancel().catch(() => undefined);
        const header = response.headers.get('Retry-After') ?? '';
        const delay = /^\d{1,4}$/.test(header) ? Number(header) * 1000 : 1000;
        if (attempt >= maxRetries || delay >= remaining()) return fail(`The language model responded with status ${response.status}`);
        clearTimeout(timer);
        await sleep(delay);
        assertProviderFence();
        guard();
        continue;
      }
      if (!response.ok) {
        await response.body?.cancel().catch(() => undefined);
        return fail(`The language model responded with status ${response.status}`);
      }
      creditsCharged = credits(undefined, response.headers);
      const calls = new Map<number, ChatToolCall>();
      const emit = (piece: string) => {
        assertProviderFence();
        const visible = toolMarkup.push(filter.push(piece));
        if (!visible) return;
        text += visible;
        request.onText?.(visible);
      };
      const apply = (chunk: {
        choices?: { delta?: Delta; message?: Delta }[];
        usage?: { prompt_tokens?: number; completion_tokens?: number };
        credits_charged?: number;
      }) => {
        const choice = chunk.choices?.[0];
        const delta = choice?.delta ?? choice?.message;
        if (typeof delta?.content === 'string') emit(delta.content);
        for (const [position, call] of (delta?.tool_calls ?? []).entries()) {
          const index = call.index ?? position;
          const known = calls.get(index) ?? { id: '', name: '', arguments: '' };
          if (call.id) known.id = call.id;
          if (call.function?.name) known.name += call.function.name;
          if (call.function?.arguments) known.arguments += call.function.arguments;
          calls.set(index, known);
        }
        if (chunk.usage) {
          input = chunk.usage.prompt_tokens ?? input;
          output = chunk.usage.completion_tokens ?? output;
        }
        if (typeof chunk.credits_charged === 'number' && chunk.credits_charged >= 0) creditsCharged = chunk.credits_charged;
      };

      reader = response.body?.getReader();
      if (!reader) return fail('The language model returned an unreadable reply');
      const decoder = new TextDecoder();
      let pending = '';
      let raw = '';
      let rawBytes=0;
      const json = (response.headers.get('content-type') ?? '').includes('application/json');
      const line = (value: string) => {
        const trimmed = value.trim();
        if (!trimmed.startsWith('data:')) return;
        const data = trimmed.slice(5).trim();
        if (!data || data === '[DONE]') return;
        try {
          apply(JSON.parse(data));
        } catch {
          // Ignore a malformed event; the stream continues.
        }
      };
      for (;;) {
        const { done, value } = await reader.read();
        assertProviderFence();
        if (done){drained=true;break;}
        rawBytes+=value.byteLength;
        if(rawBytes>8*1024*1024){
          counted=true;
          options.tokens?.add(input||Math.ceil(body.length/4),output||Math.ceil(text.length/4));
          return fail('The language model reply exceeded its size limit');
        }
        const piece = decoder.decode(value, { stream: true });
        if (json) {
          raw += piece;
          continue;
        }
        pending += piece;
        const lines = pending.split('\n');
        pending = lines.pop() ?? '';
        lines.forEach(line);
        assertProviderFence();
      }
      if (json) {
        try {
          apply(JSON.parse(raw));
        } catch {
          return fail('The language model returned an unreadable reply');
        }
      } else line(pending);
      assertProviderFence();
      const rest = toolMarkup.push(filter.flush()) + toolMarkup.flush();
      if (rest) {
        text += rest;
        request.onText?.(rest);
      }
      const toolCalls = [...calls.entries()].sort((a, b) => a[0] - b[0]).map(([, call], at) => ({ ...call, id: call.id || `call_${at}` })).filter((call) => call.name);
      if (!input) input = Math.ceil(body.length / 4);
      if (!output) output = Math.ceil((text.length + toolCalls.reduce((sum, call) => sum + call.arguments.length, 0)) / 4);
      counted = true;
      options.tokens?.add(input, output);
      if (!toolCalls.length && toolMarkup.sawTag) return fail('The language model returned an unstructured tool call');
      if (!text.trim() && !toolCalls.length) return fail('The language model returned an empty reply');
      return finish({ status: 'ok', text, toolCalls, inputTokens: input, outputTokens: output });
    } catch (error) {
      if (!counted && (input || output)) options.tokens?.add(input, output);
      counted = true;
      if(error instanceof StorageCapacityError)return fail(error.message);
      const name = (error as { name?: string })?.name;
      if (request.signal?.aborted) return fail('The request was cancelled');
      return fail(name === 'TimeoutError' || name === 'AbortError' ? 'The language model timed out' : 'The language model request failed');
    } finally {
      if(reader){
        if(!drained)void reader.cancel().catch(()=>undefined);
        reader.releaseLock();
      }
      clearTimeout(timer);
      request.signal?.removeEventListener('abort', onAbort);
    }
  }
}
