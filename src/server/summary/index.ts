// Public entry of the summary module.
export { buildPrompt, promptBudget, systemPrompt } from './prompt.ts';
export type { PromptInput } from './prompt.ts';
export { parseSummary, summaryLimits, summarySchema } from './schema.ts';
export type { ParsedSummary, PullRequestSummary, RiskLevel, SummaryFact } from './schema.ts';
export { transientAdmissionFallback, budgetMessage, createSummaryService, overviewMaxTokens } from './service.ts';
export type { SummaryOutcome, SummaryRequest, SummaryService } from './service.ts';
export { createSummaryStore, summaryMigration } from './store.ts';
export type { SummaryStore } from './store.ts';
