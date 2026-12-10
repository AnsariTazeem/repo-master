import { defaultSieModel, defaultSieUrl, loadConfig } from '../config/index.ts';
import { callSie, sieKey, type SieCallOptions } from '../sie/index.ts';
import { maxCandidates, type Candidate } from './baseline.ts';

export { defaultSieModel, defaultSieUrl, sieKey };

const instruction =
  'Rank repository snippets that directly help answer the question. Prefer the implementation or assertion that proves the behavior.';
const maxTextChars = 2000;

export type RerankResult =
  | { status: 'ok'; ids: string[]; model: string; latencyMs: number }
  | { status: 'unavailable'; reason: string };

export interface RerankOptions extends SieCallOptions {
  question: string;
  candidates: Candidate[];
  model?: string;
}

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
  const { sie } = loadConfig();
  if (!sie.apiKey) return { status: 'unavailable', reason: 'SIE_API_KEY is not set' };
  const { question, candidates } = options;
  if (!candidates.length || candidates.length > maxCandidates) {
    return { status: 'unavailable', reason: `SIE ranks between 1 and ${maxCandidates} candidates` };
  }
  const model = options.model ?? sie.model;
  const call = await callSie(
    'score',
    model,
    {
      query: { id: 'question', text: question },
      items: candidates.map(({ id, text }) => ({ id, text: text.slice(0, maxTextChars) })),
      instruction,
    },
    options,
  );
  if (call.status !== 'ok') return call;
  const scores = parseScores(call.body, new Set(candidates.map((candidate) => candidate.id)));
  if (!scores) return { status: 'unavailable', reason: 'SIE returned an invalid ranking' };

  const position = new Map(candidates.map((candidate, index) => [candidate.id, index]));
  const ranked = scores.sort((a, b) => b.score - a.score || position.get(a.id)! - position.get(b.id)!).map(({ id }) => id);
  const returned = new Set(ranked);
  const ids = [...ranked, ...candidates.map(({ id }) => id).filter((id) => !returned.has(id))];
  return { status: 'ok', ids, model, latencyMs: call.latencyMs };
}
