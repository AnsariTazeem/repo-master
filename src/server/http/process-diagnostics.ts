// In-process operational diagnostics only. This module has no HTTP route,
// browser authorization, query/header override or remote-access capability.
// Authorized local/server code may inspect its own app; external readiness
// probes get the independent, constant-size health response.
import type { FastifyInstance } from 'fastify';
import type { GithubClient } from '../repositories/index.ts';
import type { DailyBudget, SieUsageStore } from '../sie/index.ts';
import type { ChatServices } from '../chat/index.ts';
import type { QueueHooks } from '../jobs/index.ts';
import type { ViewService } from '../views/index.ts';
import type { RouteMetrics } from './metrics.ts';
import { defaultDailyInputTokens, defaultDailyOutputTokens, loadConfig } from '../config/index.ts';

interface DiagnosticsInputs {
  github?: Pick<GithubClient, 'status'>;
  sieUsage?: Pick<SieUsageStore, 'creditsToday'> & Partial<Pick<SieUsageStore, 'usageToday'>>;
  sieBudget?: DailyBudget;
  chat?: ChatServices;
  queue?: QueueHooks;
  metrics: RouteMetrics;
  views: ViewService;
}

function chatTokens(
  budget: NonNullable<ChatServices['budget']>,
  limits: { dailyInputTokens: number; dailyOutputTokens: number }
) {
  const used = budget.today();
  const left = budget.remaining(limits);
  return {
    inputToday: used.input,
    outputToday: used.output,
    inputRemaining: left.input,
    outputRemaining: left.output,
    resetsAt: new Date(Math.floor(Date.now() / 86_400_000 + 1) * 86_400_000).toISOString()
  };
}

function report({ github, sieUsage, sieBudget, chat, queue, metrics, views }: DiagnosticsInputs) {
  const { authenticated, remaining, resetAt } = github?.status?.() ?? {
    authenticated: false,
    remaining: null,
    resetAt: null
  };
  const today = sieUsage?.usageToday?.() ?? {
    credits: sieUsage?.creditsToday() ?? 0,
    inputTokens: 0,
    outputTokens: 0
  };
  const { sie } = loadConfig();
  const budgetLimits = { dailyInputTokens: sie.dailyInputTokens, dailyOutputTokens: sie.dailyOutputTokens };
  const budget = sieBudget ?? { inputTokens: defaultDailyInputTokens, outputTokens: defaultDailyOutputTokens };
  return {
    status: 'ok',
    github: {
      authenticated,
      remaining,
      resetAt: resetAt === null ? null : new Date(resetAt * 1000).toISOString()
    },
    sie: {
      creditsToday: today.credits,
      inputTokensToday: today.inputTokens,
      outputTokensToday: today.outputTokens,
      remaining: {
        inputTokens: Math.max(0, budget.inputTokens - today.inputTokens),
        outputTokens: Math.max(0, budget.outputTokens - today.outputTokens)
      },
      ...(chat?.budget ? { tokens: chatTokens(chat.budget, chat.limits ?? budgetLimits) } : {})
    },
    ...(queue ? queue.health() : {}),
    routes: metrics.report(),
    cache: { mergeViews: views.stats() },
  };
}

const readers = new WeakMap<FastifyInstance, () => ReturnType<typeof report>>();

export function registerProcessDiagnostics(app: FastifyInstance, inputs: DiagnosticsInputs): void {
  readers.set(app, () => report(inputs));
  app.addHook('onClose', async () => {
    readers.delete(app);
  });
}

/** Server-only in-memory handle; no request accepts or creates this handle. */
export function readProcessDiagnostics(app: FastifyInstance): ReturnType<typeof report> {
  const read = readers.get(app);
  if (!read) throw new Error('Process diagnostics are unavailable for this app.');
  return read();
}
