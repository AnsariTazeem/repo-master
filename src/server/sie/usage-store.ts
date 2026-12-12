import type { DatabaseSync } from 'node:sqlite';
import type { SieUsageEntry, SieUsageSink } from './transport.ts';

export const sieUsageMigration = `
  CREATE TABLE sie_usage (
    day TEXT NOT NULL,
    model TEXT NOT NULL,
    operation TEXT NOT NULL,
    calls INTEGER NOT NULL DEFAULT 0,
    failures INTEGER NOT NULL DEFAULT 0,
    credits REAL NOT NULL DEFAULT 0,
    latency_ms INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (day, model, operation)
  ) WITHOUT ROWID;
`;

export const sieTokenMigration = `
  ALTER TABLE sie_usage ADD COLUMN input_tokens INTEGER NOT NULL DEFAULT 0;
  ALTER TABLE sie_usage ADD COLUMN output_tokens INTEGER NOT NULL DEFAULT 0;
`;

/** Site-wide tokens that generation may use per UTC day. */
export interface DailyBudget {
  inputTokens: number;
  outputTokens: number;
}

export interface SieDayUsage {
  credits: number;
  inputTokens: number;
  outputTokens: number;
}

export interface SieUsageStore extends SieUsageSink {
  /** Credits charged on the current UTC day. */
  creditsToday(now?: number): number;
  /** Credits and generation tokens used on the current UTC day. */
  usageToday(now?: number): SieDayUsage;
}

const dayOf = (now: number) => new Date(now).toISOString().slice(0, 10);

/**
 * Keeps one row per day, model and operation. `log` receives each entry as it is recorded, for a structured
 * log line; entries hold the model, latency and credits only.
 */
export function createSieUsageStore(db: DatabaseSync, options: { now?: () => number; log?: (entry: SieUsageEntry) => void } = {}): SieUsageStore {
  const now = options.now ?? Date.now;
  const upsert = db.prepare(
    `INSERT INTO sie_usage (day, model, operation, calls, failures, credits, latency_ms, input_tokens, output_tokens) VALUES (?, ?, ?, 1, ?, ?, ?, ?, ?)
     ON CONFLICT (day, model, operation) DO UPDATE SET
       calls = calls + 1, failures = failures + excluded.failures, credits = credits + excluded.credits, latency_ms = latency_ms + excluded.latency_ms,
       input_tokens = input_tokens + excluded.input_tokens, output_tokens = output_tokens + excluded.output_tokens`,
  );
  const total = db.prepare(
    'SELECT COALESCE(SUM(credits), 0) AS credits, COALESCE(SUM(input_tokens), 0) AS input, COALESCE(SUM(output_tokens), 0) AS output FROM sie_usage WHERE day = ?',
  );
  return {
    record(entry) {
      try {
        upsert.run(dayOf(now()), entry.model, entry.operation, entry.ok ? 0 : 1, entry.creditsCharged, Math.round(entry.latencyMs), entry.inputTokens ?? 0, entry.outputTokens ?? 0);
      } catch {
        // A full or closed database must not break the request that made the call.
      }
      options.log?.(entry);
    },
    creditsToday: (at = now()) => Number((total.get(dayOf(at)) as { credits: number }).credits),
    usageToday(at = now()) {
      const row = total.get(dayOf(at)) as { credits: number; input: number; output: number };
      return { credits: Number(row.credits), inputTokens: Number(row.input), outputTokens: Number(row.output) };
    },
  };
}
