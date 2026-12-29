// The one place that reads the process environment. Every setting has a default and is validated here;
// the rest of the server receives the typed result.
import { resolve } from 'node:path';

export const defaultDatabasePath = '.cache/data/repo-master.db';
export const defaultGitRoot = '.cache/git';
export const defaultWorkerCount = 2;
export const maxWorkerCount = 8;
export const defaultCollectionLimit = 20;
export const defaultMergeConcurrency = 4;
export const defaultFetchLimits = { maxBytes: 64 * 1024 * 1024, maxFiles: 4000 };
export const defaultSieModel = 'Qwen/Qwen3-Reranker-0.6B';
export const defaultSieEmbedModel = 'BAAI/bge-m3';
export const defaultChunkCap = 300;
export const defaultEmbedBatch = 16;
export const defaultDailyEmbedTokens = 200_000;
export const defaultChatPerDay = 200;
export const defaultOverviewPerDay = 40;
export const defaultSieOverviewModel = 'Qwen/Qwen3.8-27B-FP8';
export const defaultSieUrl = 'https://api.superlinked.com';
export const defaultChatModel = 'Qwen/Qwen3.8-27B-FP8';
export const defaultRouterModel = 'knowledgator/gliclass-instruct-large-v1.0';
export const defaultGuardModel = 'fastino/gliguard-LLMGuardrails-300M';
export const defaultRedactModel = 'superlinked/pii-redact';
export const defaultChatMaxTokens = 700;
export const defaultOverviewMaxTokens = 900;
export const defaultDailyInputTokens = 2_000_000;
export const defaultDailyOutputTokens = 200_000;

export const defaultQueue = { concurrency: 2, importsPerVisitor: 1, indexJobsPerVisitor: 1, repositoryMs: 15 * 60_000, mergeMs: 2 * 60_000 };
export const defaultTree = { maxFiles: 1_000_000, timeMs: 60_000, mapNodes: 200 };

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

/** Most files read to look for what depends on the changed files of one revision. */
export const defaultIndexCandidates = 3000;
/** Most source bytes fetched for one revision so its files can be searched for dependents. */
export const defaultSourceFetchBytes = 256 * 1024 * 1024;

export interface Config {
  host: string;
  port: number;
  /** Shared value presented by the reverse proxy when this API is private to that proxy. */
  originSecret?: string;
  /** Absolute path of the SQLite database. */
  databasePath: string;
  /** Absolute path of the directory that holds local Git data. */
  gitRoot: string;
  /** Number of in-process index workers; 0 leaves indexing to a separate worker process. */
  workers: number;
  /** Remote prefix for fetching pinned revisions; unset selects the default. */
  fetchBase?: string;
  /** Limits on the files read to find what depends on a merge's changes; unset bytes are sized from the server's memory. */
  index: { maxBytes?: number; maxCandidates: number; sourceFetchBytes: number };
  fetch: { maxBytes: number; maxFiles: number };
  github: { token?: string };
  imports: { maxGitBytes: number; maxRepositories: number; allowedOwners: string[]; maxPerVisitor: number; mergeConcurrency: number };
  limits: { importPerHour: number; chatPerMinute: number; chatPerDay: number; overviewPerDay: number; trustProxy?: string };
  sie: {
    apiKey?: string;
    model: string;
    embedModel: string;
    /** Model that writes merged pull request overviews. */
    overviewModel: string;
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
  /** Job queue: imports run at once, per-visitor running limits, and time limits per repository import and per merge. */
  /** Summaries written ahead of any visitor, per repository per UTC day. */
  summaries: { perRepositoryDaily: number };
  queue: { concurrency: number; importsPerVisitor: number; indexJobsPerVisitor: number; repositoryMs: number; mergeMs: number };
  /** Reading one revision's tree: most files, longest listing time, and most nodes in the package map. */
  tree: { maxFiles: number; timeMs: number; mapNodes: number };
  /** Semantic index: most embedded chunks kept per merge, texts sent per embedding call, and input tokens per UTC day for all visitors. */
  embeddings: { chunkCap: number; batchSize: number; dailyTokens: number };
}

/** Builds the settings from an environment; defaults apply to unset values and invalid values are rejected where noted. */
export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  return {
    host: env.HOST ?? '127.0.0.1',
    port: parsePort(env.PORT),
    originSecret: env.ORIGIN_SECRET || undefined,
    databasePath: resolve(env.REPO_MASTER_DATA ?? defaultDatabasePath),
    gitRoot: resolve(env.REPO_MASTER_GIT_ROOT ?? defaultGitRoot),
    workers: workerCount(env.REPO_MASTER_WORKERS),
    fetchBase: env.REPO_MASTER_FETCH_BASE || undefined,
    index: {
      maxBytes: env.REPO_MASTER_INDEX_BYTES?.trim() ? positiveInteger(env.REPO_MASTER_INDEX_BYTES, 0) || undefined : undefined,
      maxCandidates: positiveInteger(env.REPO_MASTER_INDEX_CANDIDATES, defaultIndexCandidates),
      sourceFetchBytes: positiveInteger(env.REPO_MASTER_SOURCE_FETCH_BYTES, defaultSourceFetchBytes),
    },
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
      mergeConcurrency: Math.min(positiveInteger(env.REPO_MASTER_MERGE_CONCURRENCY, defaultMergeConcurrency), 16),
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
      overviewModel: env.SIE_OVERVIEW_MODEL?.trim() || defaultSieOverviewModel,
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
    summaries: { perRepositoryDaily: positiveInteger(env.REPO_MASTER_SUMMARY_REPOSITORY_DAILY, 10) },
    queue: {
      concurrency: Math.min(positiveInteger(env.REPO_MASTER_IMPORT_CONCURRENCY, defaultQueue.concurrency), maxWorkerCount),
      importsPerVisitor: positiveInteger(env.REPO_MASTER_VISITOR_IMPORTS, defaultQueue.importsPerVisitor),
      indexJobsPerVisitor: positiveInteger(env.REPO_MASTER_VISITOR_INDEX_JOBS, defaultQueue.indexJobsPerVisitor),
      repositoryMs: positiveInteger(env.REPO_MASTER_IMPORT_TIME_MS, defaultQueue.repositoryMs),
      mergeMs: positiveInteger(env.REPO_MASTER_MERGE_TIME_MS, defaultQueue.mergeMs),
    },
    tree: {
      maxFiles: positiveInteger(env.REPO_MASTER_TREE_FILES, defaultTree.maxFiles),
      timeMs: positiveInteger(env.REPO_MASTER_TREE_TIME_MS, defaultTree.timeMs),
      mapNodes: Math.max(2, positiveInteger(env.REPO_MASTER_MAP_NODES, defaultTree.mapNodes)),
    },
    embeddings: {
      chunkCap: positiveInteger(env.REPO_MASTER_EMBED_CHUNK_CAP, defaultChunkCap),
      batchSize: Math.min(positiveInteger(env.REPO_MASTER_EMBED_BATCH, defaultEmbedBatch), 128),
      dailyTokens: positiveInteger(env.REPO_MASTER_EMBED_DAILY_TOKENS, defaultDailyEmbedTokens),
    },
  };
}

/** Registered local Git inherits its locale. Decline the optimization if any
 * relevant setting is outside the validated C-family, even if another wins. */
export function hasPortableGitLocale(
  env: Readonly<Partial<Record<'LC_ALL' | 'LC_CTYPE' | 'LC_COLLATE' | 'LANG', string>>> = process.env,
): boolean {
  const locale = /^(?:C|POSIX|C\.UTF-?8)$/i;
  return [env.LC_ALL, env.LC_CTYPE, env.LC_COLLATE, env.LANG].every(value => !value || locale.test(value));
}

/** A copy of the process environment, for child processes that must inherit it. */
export const inheritedEnvironment = (): NodeJS.ProcessEnv => ({ ...process.env });
