import type { DatabaseSync } from 'node:sqlite';
import type { PullRequestSummary } from './schema.ts';

export const summaryMigration = `
  CREATE TABLE overview_summaries (
    cache_key TEXT PRIMARY KEY,
    repository TEXT NOT NULL,
    model TEXT NOT NULL,
    body TEXT NOT NULL,
    created_at INTEGER NOT NULL
  ) WITHOUT ROWID;
  CREATE INDEX overview_summaries_repository ON overview_summaries (repository);
`;

export interface StoredSummary {
  summary: PullRequestSummary;
  model: string;
  generatedAt: string;
}

export interface SummaryStore {
  get(cacheKey: string): StoredSummary | undefined;
  put(cacheKey: string, repository: string, model: string, summary: PullRequestSummary, now?: number): void;
  removeRepository(repository: string): void;
}

/** Generated overviews by cache key, so a merge is written once and repeat opens cost nothing. */
export function createSummaryStore(db: DatabaseSync): SummaryStore {
  const select = db.prepare('SELECT model, body, created_at FROM overview_summaries WHERE cache_key = ?');
  const upsert = db.prepare(
    `INSERT INTO overview_summaries (cache_key, repository, model, body, created_at) VALUES (?, ?, ?, ?, ?)
     ON CONFLICT (cache_key) DO UPDATE SET model = excluded.model, body = excluded.body, created_at = excluded.created_at`,
  );
  const remove = db.prepare('DELETE FROM overview_summaries WHERE repository = ?');
  return {
    get(cacheKey) {
      const row = select.get(cacheKey) as { model: string; body: string; created_at: number } | undefined;
      if (!row) return undefined;
      try {
        return { summary: JSON.parse(row.body) as PullRequestSummary, model: row.model, generatedAt: new Date(row.created_at).toISOString() };
      } catch {
        return undefined;
      }
    },
    put(cacheKey, repository, model, summary, now = Date.now()) {
      upsert.run(cacheKey, repository, model, JSON.stringify(summary), now);
    },
    removeRepository(repository) {
      remove.run(repository);
    },
  };
}
