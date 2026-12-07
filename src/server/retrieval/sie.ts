import { maxCandidates, type Candidate } from './baseline.ts';

export const defaultSieModel = 'Qwen/Qwen3-Reranker-0.6B';
export const defaultSieUrl = 'https://api.superlinked.com';

const instruction =
  'Rank repository snippets that directly help answer the question. Prefer the implementation or assertion that proves the behavior.';
const maxTextChars = 2000;
const retryStatuses = new Set([429, 503]);

export type RerankResult =
  | { status: 'ok'; ids: string[]; model: string; latencyMs: number }
  | { status: 'unavailable'; reason: string };

export interface RerankOptions {
  question: string;
  candidates: Candidate[];
  model?: string;
  baseUrl?: string;
  /** Bound for the whole call, including retries. */
  timeoutMs?: number;
  /** Retries after a 429 or 503 reply. */
  maxRetries?: number;
  fetch?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
}

const wait = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** The key is read from the process environment at call time and only ever placed in the request header. */
export const sieKey = () => process.env.SIE_API_KEY?.trim() || undefined;

function parseScores(body: unknown, sent: Set<string>): { id: string; score: number }[] | undefined {
  const rows = (body as { scores?: unknown } | null)?.scores;
  if (!Array.isArray(rows) || !rows.length) return undefined;
  const seen = new Set<string>();
  const scores: { id: string; score: number }[] = [];
  for (const row of rows as Array<{ item_id?: unknown; score?: unknown }>) {
    const id = row?.item_id;
    if (typeof id !== 'string' || !sent.has(id) || seen.has(id)) return undefined;
    if (typeof row.score !== 'number' || !Number.isFinite(row.score)) return undefined;
    seen.add(id);
    scores.push({ id, score: row.score });
  }
  return scores;
}

/**
 * Reranks capped candidates with the hosted SIE score route. Any failure returns `unavailable` with a
 * reason that never includes the key or the reply body.
 */
export async function rerankWithSie(options: RerankOptions): Promise<RerankResult> {
  const key = sieKey();
  if (!key) return { status: 'unavailable', reason: 'SIE_API_KEY is not set' };
  const { question, candidates } = options;
  if (!candidates.length || candidates.length > maxCandidates) {
    return { status: 'unavailable', reason: `SIE ranks between 1 and ${maxCandidates} candidates` };
  }
  const model = options.model ?? process.env.SIE_RERANK_MODEL?.trim() ?? defaultSieModel;
  const baseUrl = (options.baseUrl ?? process.env.SIE_BASE_URL?.trim() ?? defaultSieUrl).replace(/\/+$/, '');
  const timeoutMs = options.timeoutMs ?? 20_000;
  const maxRetries = options.maxRetries ?? 2;
  const send = options.fetch ?? fetch;
  const sleep = options.sleep ?? wait;
  const body = JSON.stringify({
    query: { id: 'question', text: question },
    items: candidates.map(({ id, text }) => ({ id, text: text.slice(0, maxTextChars) })),
    instruction,
  });
  const url = `${baseUrl}/v1/score/${encodeURIComponent(model)}`;
  const began = Date.now();
  const remaining = () => timeoutMs - (Date.now() - began);

  for (let attempt = 0; ; attempt += 1) {
    if (remaining() <= 0) return { status: 'unavailable', reason: 'SIE request timed out' };
    let response: Response;
    let reply: unknown;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(new DOMException('timed out', 'TimeoutError')), remaining());
    try {
      response = await send(url, {
        method: 'POST',
        redirect: 'error',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json', Authorization: `Bearer ${key}` },
        body,
        signal: controller.signal,
      });
      // The reply body is read under the same deadline.
      if (response.ok) reply = await response.json().catch(() => undefined);
    } catch (error) {
      const timedOut = (error as { name?: string })?.name === 'TimeoutError' || (error as { name?: string })?.name === 'AbortError';
      return { status: 'unavailable', reason: timedOut ? 'SIE request timed out' : 'SIE request failed' };
    } finally {
      clearTimeout(timer);
    }

    if (retryStatuses.has(response.status)) {
      const header = response.headers.get('Retry-After') ?? '';
      const delay = /^\d{1,4}$/.test(header) ? Number(header) * 1000 : 1000;
      if (attempt >= maxRetries || delay >= remaining()) {
        return { status: 'unavailable', reason: `SIE responded with status ${response.status}` };
      }
      await sleep(delay);
      continue;
    }
    if (!response.ok) return { status: 'unavailable', reason: `SIE responded with status ${response.status}` };

    if (reply === undefined) return { status: 'unavailable', reason: 'SIE returned an unreadable reply' };
    const scores = parseScores(reply, new Set(candidates.map((candidate) => candidate.id)));
    if (!scores) return { status: 'unavailable', reason: 'SIE returned an invalid ranking' };

    const position = new Map(candidates.map((candidate, index) => [candidate.id, index]));
    const ranked = scores
      .sort((a, b) => b.score - a.score || position.get(a.id)! - position.get(b.id)!)
      .map(({ id }) => id);
    const returned = new Set(ranked);
    const ids = [...ranked, ...candidates.map(({ id }) => id).filter((id) => !returned.has(id))];
    return { status: 'ok', ids, model, latencyMs: Date.now() - began };
  }
}
