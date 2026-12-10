// The one place that reads the process environment. Every setting has a default and is validated here;
// the rest of the server receives the typed result.
import { resolve } from 'node:path';

export const defaultDatabasePath = '.cache/data/repo-master.db';
export const defaultGitRoot = '.cache/git';
export const defaultWorkerCount = 1;
export const maxWorkerCount = 8;
export const defaultCollectionLimit = 20;
export const defaultFetchLimits = { maxBytes: 64 * 1024 * 1024, maxFiles: 4000 };
export const defaultSieModel = 'Qwen/Qwen3-Reranker-0.6B';
export const defaultSieEmbedModel = 'BAAI/bge-m3';
export const defaultChunkCap = 2000;
export const defaultEmbedBatch = 16;
export const defaultChatPerDay = 200;
export const defaultOverviewPerDay = 40;
export const defaultSieUrl = 'https://api.superlinked.com';
export const defaultChatModel = 'Qwen/Qwen3.8-27B-FP8';
export const defaultRouterModel = 'knowledgator/gliclass-instruct-large-v1.0';
export const defaultGuardModel = 'fastino/gliguard-LLMGuardrails-300M';
export const defaultRedactModel = 'superlinked/pii-redact';
export const defaultChatMaxTokens = 700;
export const defaultOverviewMaxTokens = 900;
export const defaultDailyInputTokens = 2_000_000;
export const defaultDailyOutputTokens = 200_000;

export class ConfigError extends Error {}

/** Reads a limit from an environment value; blank or invalid values mean unset. */
export function parseLimit(value: string | undefined): number | undefined {
  return value && /^\d{1,15}$/.test(value.trim()) ? Number(value) : undefined;
}

/** `true` and `1` select the standard forwarding header; any other text names the header; `false` and blank disable it. */
export function parseTrustProxy(value: string | undefined): string | undefined {
  const text = value?.trim().toLowerCase();
  if (!text || text === 'false' || text === '0') return undefined;
  return text === 'true' || text === '1' ? 'x-forwarded-for' : /^[a-z0-9-]{1,64}$/.test(text) ? text : undefined;
}

export const parseAllowedOwners = (value: string | undefined): string[] =>
  (value ?? '')
    .split(',')
    .map((owner) => owner.trim().toLowerCase())
    .filter(Boolean);

export function workerCount(value: string | undefined): number {
  if (value === undefined || !/^\d+$/.test(value.trim())) return defaultWorkerCount;
  return Math.min(Number(value), maxWorkerCount);
}

const positiveInteger = (value: string | undefined, fallback: number) => {
  const text = value?.trim() ?? '';
  return /^[1-9]\d{0,15}$/.test(text) && Number.isSafeInteger(Number(text)) ? Number(text) : fallback;
};

function parsePort(value: string | undefined): number {
  if (value === undefined) return 3001;
  const port = Number(value);
  if (!/^\d{1,5}$/.test(value.trim()) || port > 65535) throw new ConfigError('PORT must be a whole number from 0 to 65535');
  return port;
}

export interface Config {
  host: string;
  port: number;
  /** Absolute path of the SQLite database. */
  databasePath: string;
  /** Absolute path of the directory that holds local Git data. */
  gitRoot: string;
  /** Number of in-process index workers; 0 leaves indexing to a separate worker process. */
  workers: number;
  /** Remote prefix for fetching pinned revisions; unset selects the default. */
  fetchBase?: string;
  /** Largest file count for `npm run index`; unset selects the default. */
  indexBudget?: number;
  fetch: { maxBytes: number; maxFiles: number };
  github: { token?: string };
  imports: { maxGitBytes: number; maxRepositories: number; allowedOwners: string[]; maxPerVisitor: number };
  limits: { importPerHour: number; chatPerMinute: number; chatPerDay: number; overviewPerDay: number; trustProxy?: string };
  sie: {
    apiKey?: string;
    model: string;
    embedModel: string;
    baseUrl: string;
    chatModel: string;
    routerModel: string;
    guardModel: string;
    redactModel: string;
    /** Largest reply, in tokens, for a chat answer and for a generated overview. */
    chatMaxTokens: number;
    overviewMaxTokens: number;
    /** Site-wide tokens of generation per UTC day; reaching either limit switches to evidence answers. */
    dailyInputTokens: number;
    dailyOutputTokens: number;
  };
  /** Semantic index: most embedded chunks kept per repository and texts sent per embedding call. */
  embeddings: { chunkCap: number; batchSize: number };
}

/** Builds the settings from an environment; defaults apply to unset values and invalid values are rejected where noted. */
export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const budget = env.REPO_MASTER_INDEX_BUDGET;
  return {
    host: env.HOST ?? '127.0.0.1',
    port: parsePort(env.PORT),
    databasePath: resolve(env.REPO_MASTER_DATA ?? defaultDatabasePath),
    gitRoot: resolve(env.REPO_MASTER_GIT_ROOT ?? defaultGitRoot),
    workers: workerCount(env.REPO_MASTER_WORKERS),
    fetchBase: env.REPO_MASTER_FETCH_BASE || undefined,
    indexBudget: budget ? Number(budget) : undefined,
    fetch: {
      maxBytes: positiveInteger(env.REPO_MASTER_FETCH_BYTES, defaultFetchLimits.maxBytes),
      maxFiles: positiveInteger(env.REPO_MASTER_FETCH_FILES, defaultFetchLimits.maxFiles),
    },
    github: { token: env.GITHUB_TOKEN },
    imports: {
      maxGitBytes: parseLimit(env.REPO_MASTER_MAX_GIT_BYTES) ?? 20 * 1024 ** 3,
      maxRepositories: parseLimit(env.REPO_MASTER_MAX_REPOS) ?? 50,
      allowedOwners: parseAllowedOwners(env.REPO_MASTER_ALLOWED_OWNERS),
      maxPerVisitor: parseLimit(env.REPO_MASTER_COLLECTION_LIMIT) ?? defaultCollectionLimit,
    },
    limits: {
      importPerHour: parseLimit(env.REPO_MASTER_IMPORT_LIMIT) ?? 20,
      chatPerMinute: parseLimit(env.REPO_MASTER_CHAT_LIMIT) ?? 30,
      chatPerDay: parseLimit(env.REPO_MASTER_CHAT_DAILY_LIMIT) ?? defaultChatPerDay,
      overviewPerDay: parseLimit(env.REPO_MASTER_OVERVIEW_DAILY_LIMIT) ?? defaultOverviewPerDay,
      trustProxy: parseTrustProxy(env.REPO_MASTER_TRUST_PROXY),
    },
    sie: {
      apiKey: env.SIE_API_KEY?.trim() || undefined,
      model: env.SIE_RERANK_MODEL?.trim() ?? defaultSieModel,
      embedModel: env.SIE_EMBED_MODEL?.trim() || defaultSieEmbedModel,
      baseUrl: (env.SIE_BASE_URL?.trim() ?? defaultSieUrl).replace(/\/+$/, ''),
      chatModel: env.SIE_CHAT_MODEL?.trim() || defaultChatModel,
      routerModel: env.SIE_ROUTER_MODEL?.trim() || defaultRouterModel,
      guardModel: env.SIE_GUARD_MODEL?.trim() || defaultGuardModel,
      redactModel: env.SIE_REDACT_MODEL?.trim() || defaultRedactModel,
      chatMaxTokens: positiveInteger(env.SIE_CHAT_MAX_TOKENS, defaultChatMaxTokens),
      overviewMaxTokens: positiveInteger(env.SIE_OVERVIEW_MAX_TOKENS, defaultOverviewMaxTokens),
      dailyInputTokens: positiveInteger(env.SIE_DAILY_INPUT_TOKENS, defaultDailyInputTokens),
      dailyOutputTokens: positiveInteger(env.SIE_DAILY_OUTPUT_TOKENS, defaultDailyOutputTokens),
    },
    embeddings: {
      chunkCap: positiveInteger(env.REPO_MASTER_EMBED_CHUNK_CAP, defaultChunkCap),
      batchSize: Math.min(positiveInteger(env.REPO_MASTER_EMBED_BATCH, defaultEmbedBatch), 128),
    },
  };
}

/** A copy of the process environment, for child processes that must inherit it. */
export const inheritedEnvironment = (): NodeJS.ProcessEnv => ({ ...process.env });
