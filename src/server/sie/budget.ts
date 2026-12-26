import { artifactContentPrefix } from '../access/index.ts';
import { createHash } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';

export const sieBudgetMigration = `
  CREATE TABLE sie_budget (
    day TEXT PRIMARY KEY,
    input_tokens INTEGER NOT NULL DEFAULT 0,
    output_tokens INTEGER NOT NULL DEFAULT 0
  ) WITHOUT ROWID;
  CREATE TABLE sie_cache (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL,
    created_at INTEGER NOT NULL
  ) WITHOUT ROWID;
`;

export interface TokenLimits {
  dailyInputTokens: number;
  dailyOutputTokens: number;
}

export interface TokenUse {
  input: number;
  output: number;
}

export interface SieBudget {
  /** Adds the tokens a response reported to today's total (UTC). */
  add(input: number, output: number): void;
  today(now?: number): TokenUse;
  /** True once either daily limit is reached. */
  exhausted(limits: TokenLimits, now?: number): boolean;
  remaining(limits: TokenLimits, now?: number): TokenUse;
}

/** Results of model calls, kept by a hash of the call's content so repeated work costs nothing. */
export interface SieCache {
  get(key: string): string | undefined;
  set(key: string, value: string): void;
}

const dayOf = (now: number) => new Date(now).toISOString().slice(0, 10);
const keepMs = 7 * 86_400_000;

/** A stable key for one kind of call on one model with one text. */
export const contentKey = (kind: string, model: string, text: string) =>
  createHash('sha256').update(`${kind}\0${model}\0${text}`).digest('hex');

export function createSieBudget(db: DatabaseSync, options: { now?: () => number } = {}): SieBudget {
  const clock = options.now ?? Date.now;
  const upsert = db.prepare(
    `INSERT INTO sie_budget (day, input_tokens, output_tokens) VALUES (?, ?, ?)
     ON CONFLICT (day) DO UPDATE SET input_tokens = input_tokens + excluded.input_tokens, output_tokens = output_tokens + excluded.output_tokens`,
  );
  const read = db.prepare('SELECT input_tokens AS input, output_tokens AS output FROM sie_budget WHERE day = ?');
  const today = (now = clock()): TokenUse => {
    const row = read.get(dayOf(now)) as TokenUse | undefined;
    return { input: row?.input ?? 0, output: row?.output ?? 0 };
  };
  const remaining = (limits: TokenLimits, now?: number): TokenUse => {
    const used = today(now);
    return { input: Math.max(0, limits.dailyInputTokens - used.input), output: Math.max(0, limits.dailyOutputTokens - used.output) };
  };
  return {
    add(input, output) {
      try {
        upsert.run(dayOf(clock()), Math.max(0, Math.round(input)), Math.max(0, Math.round(output)));
      } catch {
        // A closed database must not break the request that made the call.
      }
    },
    today,
    remaining,
    exhausted(limits, now) {
      const left = remaining(limits, now);
      return left.input <= 0 || left.output <= 0;
    },
  };
}

export function createSieCache(db: DatabaseSync, options: { now?: () => number } = {}): SieCache {
  const clock = options.now ?? Date.now;
  const read = db.prepare('SELECT value FROM sie_cache WHERE key = ?');
  const write = db.prepare('INSERT OR REPLACE INTO sie_cache (key, value, created_at) VALUES (?, ?, ?)');
  const pruneLegacy = db.prepare("DELETE FROM sie_cache WHERE created_at < ? AND key NOT LIKE 'artifact:%' AND key NOT LIKE 'retained:%'");
  const pruneArtifact = db.prepare('DELETE FROM sie_cache WHERE key >= ? AND key < ? AND created_at < ?');
  let writes = 0;
  return {
    get(key) {
      try {
        return (read.get(key) as { value: string } | undefined)?.value;
      } catch {
        return undefined;
      }
    },
    set(key, value) {
      try {
        write.run(key, value, clock());
        if (++writes % 200 === 0) {
          const prefix = artifactContentPrefix(key);
          // Old receipt/cache keys remain physical evidence, never swept by a new generation.
          if (prefix) pruneArtifact.run(prefix, prefix + '~', clock() - keepMs);
          else pruneLegacy.run(clock() - keepMs);
        }
      } catch {
        // Losing a cached result only costs a repeat call.
      }
    },
  };
}

/** An in-memory cache for callers that have no database. */
export function createMemoryCache(): SieCache {
  const entries = new Map<string, string>();
  return {
    get: (key) => entries.get(key),
    set(key, value) {
      entries.set(key, value);
      if (entries.size > 1000) entries.delete(entries.keys().next().value!);
    },
  };
}
