// The one place that talks to SIE Serverless: bearer key, timeout, one retry after a 429 or 503 reply,
// and a usage record per call. Failures come back as `unavailable` with a reason that never holds the key,
// the reply body or user text.
import { assertProviderFence, currentRepositoryFence } from '../access/index.ts';
import { loadConfig } from '../config/index.ts';
import { StorageCapacityError } from '../capacity/index.ts';
import { hasProviderResultStorage, providerStorageBytes, providerReplyLimit, readProviderJson, withProviderTransport } from './storage.ts';

const retryStatuses = new Set([429, 503]);

/** One finished call, as reported to the usage sink. It never carries the key or any text sent. */
export interface SieUsageEntry {
  model: string;
  operation: 'encode' | 'score' | 'extract' | 'chat';
  latencyMs: number;
  /** Credits SIE charged for the call; 0 when the reply did not say. */
  creditsCharged: number;
  ok: boolean;
  /** Tokens the reply's usage field reports; 0 when it did not say. */
  inputTokens?: number;
  outputTokens?: number;
}

export interface SieUsageSink {
  record(entry: SieUsageEntry): void;
}

export interface SieCallOptions {
  baseUrl?: string;
  /** Bound for the whole call, including the retry. */
  timeoutMs?: number;
  /** Retries after a 429 or 503 reply. */
  maxRetries?: number;
  fetch?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
  usage?: SieUsageSink;
}

export type SieCallResult = { status: 'ok'; body: unknown; latencyMs: number; creditsCharged: number } | { status: 'unavailable'; reason: string };

export const wait = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** The key is read from the process environment at call time and only ever placed in the request header. */
export const sieKey = () => loadConfig().sie.apiKey;

export function credits(body: unknown, headers: Headers): number {
  const fromBody = (body as { credits_charged?: unknown } | null)?.credits_charged;
  if (typeof fromBody === 'number' && Number.isFinite(fromBody) && fromBody >= 0) return fromBody;
  const fromHeader = Number(headers.get('x-sie-credits-debited'));
  return Number.isFinite(fromHeader) && fromHeader > 0 ? fromHeader : 0;
}

function tokenUsage(body: unknown): { inputTokens: number; outputTokens: number } | undefined {
  const usage = (body as { usage?: { prompt_tokens?: unknown; completion_tokens?: unknown } } | null)?.usage;
  const count = (value: unknown) => (typeof value === 'number' && Number.isFinite(value) && value > 0 ? Math.round(value) : 0);
  return usage ? { inputTokens: count(usage.prompt_tokens), outputTokens: count(usage.completion_tokens) } : undefined;
}

/** Posts a JSON body to `/v1/<operation>/<model>` (or `/v1/chat/completions` for chat) and returns the parsed JSON reply. */
export async function callSie(
  operation: SieUsageEntry['operation'],
  model: string,
  payload: unknown,
  options: SieCallOptions = {},
): Promise<SieCallResult> {
  assertProviderFence();
  if(!sieKey())return {status:'unavailable',reason:'SIE_API_KEY is not set'};
  const persistent=hasProviderResultStorage();
  try{
    return await withProviderTransport(providerStorageBytes(operation,payload),
      guard=>callReserved(operation,model,payload,options,guard));
  }catch(error){
    if(!(error instanceof StorageCapacityError)||persistent)throw error;
    return {status:'unavailable',reason:error.message};
  }
}

async function callReserved(
  operation:SieUsageEntry['operation'],model:string,payload:unknown,options:SieCallOptions,guard:()=>void,
):Promise<SieCallResult>{
  assertProviderFence();
  const { sie } = loadConfig();
  const key = sie.apiKey;
  if (!key) return { status: 'unavailable', reason: 'SIE_API_KEY is not set' };
  const baseUrl = (options.baseUrl ?? sie.baseUrl).replace(/\/+$/, '');
  const timeoutMs = options.timeoutMs ?? 20_000;
  const maxRetries = options.maxRetries ?? 1;
  const send = options.fetch ?? fetch;
  const sleep = options.sleep ?? wait;
  const body = JSON.stringify(payload);
  const url = operation === 'chat' ? `${baseUrl}/v1/chat/completions` : `${baseUrl}/v1/${operation}/${encodeURIComponent(model)}`;
  const began = Date.now();
  const remaining = () => timeoutMs - (Date.now() - began);
  const finish = (result: SieCallResult, creditsCharged = 0): SieCallResult => {
    const tokens = result.status === 'ok' ? tokenUsage(result.body) : undefined;
    options.usage?.record({ model, operation, latencyMs: Date.now() - began, creditsCharged, ok: result.status === 'ok', ...tokens });
    assertProviderFence();
    guard();
    return result;
  };

  for (let attempt = 0; ; attempt += 1) {
    assertProviderFence();
    guard();
    if (remaining() <= 0) return finish({ status: 'unavailable', reason: 'SIE request timed out' });
    let response: Response;
    let reply: unknown;
    const controller = new AbortController();
    const scopeSignal = currentRepositoryFence()?.signal;
    const signal = scopeSignal ? AbortSignal.any([controller.signal, scopeSignal]) : controller.signal;
    const timer = setTimeout(() => controller.abort(new DOMException('timed out', 'TimeoutError')), remaining());
    try {
      response = await send(url, {
        method: 'POST',
        redirect: 'error',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json', Authorization: `Bearer ${key}` },
        body,
        signal,
      });
      // The reply body is read under the same deadline. No retry or result can outlive the original grant.
      if (response.ok) reply = await readProviderJson(response,providerReplyLimit(operation,payload),signal);
      else await response.body?.cancel().catch(()=>undefined);
    } catch (error) {
      if(error instanceof StorageCapacityError)throw error;
      const timedOut = (error as { name?: string })?.name === 'TimeoutError' || (error as { name?: string })?.name === 'AbortError';
      return finish({ status: 'unavailable', reason: timedOut ? 'SIE request timed out' : 'SIE request failed' });
    } finally {
      clearTimeout(timer);
    }

    if (retryStatuses.has(response.status)) {
      assertProviderFence();
      const header = response.headers.get('Retry-After') ?? '';
      const delay = /^\d{1,4}$/.test(header) ? Number(header) * 1000 : 1000;
      if (attempt >= maxRetries || delay >= remaining()) {
        return finish({ status: 'unavailable', reason: `SIE responded with status ${response.status}` });
      }
      await sleep(delay);
      assertProviderFence();
      try{guard();}
      catch(error){
        if(!(error instanceof StorageCapacityError))throw error;
        // The first request was already sent. Account for its known result,
        // then deny the next send even if storage fell below the floor.
        return finish({status:'unavailable',reason:error.message},credits(undefined,response.headers));
      }
      continue;
    }
    if (!response.ok) return finish({ status: 'unavailable', reason: `SIE responded with status ${response.status}` });
    if (reply === undefined) return finish({ status: 'unavailable', reason: 'SIE returned an unreadable reply' },credits(undefined,response.headers));
    const creditsCharged = credits(reply, response.headers);
    return finish({ status: 'ok', body: reply, latencyMs: Date.now() - began, creditsCharged }, creditsCharged);
  }
}
