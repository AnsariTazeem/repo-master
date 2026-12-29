import { assertRepositoryFence, scopedRepositoryKey } from '../access/index.ts';
// Writes one overview per merge revision: daily budget first, then the cache and the visitor cap, then one SIE chat call.
// Every other outcome is a fallback, so the computed overview is always available.
import { createHash } from 'node:crypto';
import { loadConfig } from '../config/index.ts';
import { callSie, withProviderResultStorage, type DailyBudget, type SieCallOptions } from '../sie/index.ts';
import { parseSummary, summarySchema, type PullRequestSummary } from './schema.ts';
import type { SummaryStore } from './store.ts';

/** Output limit for one generated overview. */
export const overviewMaxTokens = 900;
const promptVersion = 'overview-2';

export const budgetMessage = 'Daily AI limit reached; showing source evidence';
const capMessage = 'Daily limit of generated overviews reached; showing the computed overview';
const unavailableMessage = 'The summary is unavailable; showing the computed overview';

export type SummaryOutcome =
  | { state: 'ready'; summary: PullRequestSummary; model: string; generatedAt: string; cached: boolean }
  | { state: 'fallback'; reason: 'unavailable' | 'visitor-cap' | 'daily-budget'; message: string };

// Exactly the existing wire shape. The internal singleton lets the view avoid
// holding one request's transient pressure as a failure for the entire revision.
export const transientAdmissionFallback = Object.freeze({
  state: 'fallback', reason: 'unavailable', message: unavailableMessage,
} as const);

export interface SummaryRequest {
  repository: string;
  merge: number;
  before: string;
  landed: string;
  regenerate?: boolean;
  /** Reads the merge's landed paths and the user message; called only when a model call is needed. */
  prepare: () => Promise<{ paths: ReadonlySet<string>; prompt: string; system: string } | undefined>;
  /** A personal wait is distinct from shared admission pressure. */
  takeVisitorCap: () => number | 'busy' | undefined;
}

export interface SummaryServiceOptions {
  store: SummaryStore;
  usage: { usageToday(): { inputTokens: number; outputTokens: number } };
  sie?: SieCallOptions;
  /** Defaults to the configured model and daily budget. */
  model?: string;
  budget?: DailyBudget;
}

export function createSummaryService(options: SummaryServiceOptions) {
  const inflight = new Map<string, Promise<SummaryOutcome>>();
  const settings = () => {
    const { sie } = loadConfig();
    return { model: options.model ?? sie.overviewModel, budget: options.budget ?? { inputTokens: sie.dailyInputTokens, outputTokens: sie.dailyOutputTokens } };
  };

  async function generate(request: SummaryRequest, key: string, model: string, storage:{check():void}): Promise<SummaryOutcome> {
    const fallback = (reason: 'unavailable'): SummaryOutcome => ({ state: 'fallback', reason, message: unavailableMessage });
    assertRepositoryFence();
    const prepared = await request.prepare().catch(() => undefined);
    assertRepositoryFence();
    if (!prepared) return fallback('unavailable');
    const result = await callSie(
      'chat',
      model,
      {
        model,
        max_tokens: overviewMaxTokens,
        temperature: 0.2,
        messages: [
          { role: 'system', content: prepared.system },
          { role: 'user', content: prepared.prompt },
        ],
        response_format: { type: 'json_schema', json_schema: { name: 'pull_request_overview', strict: true, schema: summarySchema } },
      },
      { timeoutMs: 60_000, ...options.sie },
    );
    assertRepositoryFence();
    if (result.status !== 'ok') return fallback('unavailable');
    const content = (result.body as { choices?: Array<{ message?: { content?: unknown } }> } | null)?.choices?.[0]?.message?.content;
    let parsed: unknown;
    try {
      parsed = typeof content === 'string' ? JSON.parse(content) : undefined;
    } catch {
      return fallback('unavailable');
    }
    const checked = parseSummary(parsed, prepared.paths);
    if (!checked.ok) return fallback('unavailable');
    const writtenAt = Date.now();
    storage.check();
    assertRepositoryFence();
    options.store.put(key, request.repository, model, checked.summary, writtenAt);
    // The same instant the store reports on later reads.
    return { state: 'ready', summary: checked.summary, model, generatedAt: new Date(writtenAt).toISOString(), cached: false };
  }

  return {
    /** Cache key of a merge revision: repository, merge, both pinned revisions, model and prompt version. */
    cacheKey: (request: Pick<SummaryRequest, 'repository' | 'merge' | 'before' | 'landed'>, model = settings().model) =>
      createHash('sha256').update([promptVersion, scopedRepositoryKey(request.repository), request.merge, request.before, request.landed, model].join('\0')).digest('hex'),

    /** The stored summary of a revision, if one was written; never calls the model. */
    peek(request: Pick<SummaryRequest, 'repository' | 'merge' | 'before' | 'landed'>): Extract<SummaryOutcome, { state: 'ready' }> | undefined {
      assertRepositoryFence();
      const stored = options.store.get(this.cacheKey(request));
      return stored ? { state: 'ready', summary: stored.summary, model: stored.model, generatedAt: stored.generatedAt, cached: true } : undefined;
    },

    /** True when today's generation tokens are used up. */
    exhausted(): boolean {
      const { budget } = settings();
      const used = options.usage.usageToday();
      return used.inputTokens >= budget.inputTokens || used.outputTokens >= budget.outputTokens;
    },

    async summarize(request: SummaryRequest): Promise<SummaryOutcome> {
      assertRepositoryFence();
      const { model, budget } = settings();
      const key = this.cacheKey(request, model);
      const used = options.usage.usageToday();
      if (used.inputTokens >= budget.inputTokens || used.outputTokens >= budget.outputTokens) {
        return { state: 'fallback', reason: 'daily-budget', message: budgetMessage };
      }
      if (!request.regenerate) {
        const stored = options.store.get(key);
        if (stored) return { state: 'ready', summary: stored.summary, model: stored.model, generatedAt: stored.generatedAt, cached: true };
      }
      if (!loadConfig().sie.apiKey) return { state: 'fallback', reason: 'unavailable', message: unavailableMessage };
      const running = inflight.get(key);
      if (running) { const outcome = await running; assertRepositoryFence(); return outcome; }
      const work=withProviderResultStorage('chat',null,async storage=>{
        const admission = request.takeVisitorCap();
        if (admission === 'busy') return transientAdmissionFallback;
        if (admission !== undefined) return { state: 'fallback', reason: 'visitor-cap', message: capMessage } as const;
        return generate(request,key,model,storage);
      }).finally(()=>inflight.delete(key));
      inflight.set(key, work);
      const outcome = await work;
      assertRepositoryFence();
      return outcome;
    },
  };
}

export type SummaryService = ReturnType<typeof createSummaryService>;
