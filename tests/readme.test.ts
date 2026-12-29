import { deepStrictEqual, ok } from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { loadConfig } from '../src/server/config/load.ts';

const readme = readFileSync('README.md', 'utf8');
const section = (title: string) => readme.split(/^## /m).find((part) => part.startsWith(`${title}\n`)) ?? '';

const sourceFiles = (dir: string): string[] =>
  readdirSync(dir, { withFileTypes: true }).flatMap((entry) =>
    entry.isDirectory() ? sourceFiles(join(dir, entry.name)) : [join(dir, entry.name)],
  );
const code = [...sourceFiles('src'), ...sourceFiles('scripts')].map((file) => readFileSync(file, 'utf8')).join('\n');

const rows = section('Configuration')
  .split('\n')
  .filter((line) => line.startsWith('| `'))
  .map((line) => {
    const cells = line.split('|').map((cell) => cell.trim());
    return { name: cells[1].replace(/`/g, ''), fallback: cells[2].match(/^`([^`]*)`$/)?.[1] ?? cells[2] };
  });

test('every npm script in the README exists in package.json', () => {
  const scripts = Object.keys(JSON.parse(readFileSync('package.json', 'utf8')).scripts);
  const used = [...readme.matchAll(/npm run ([\w:-]+)/g)].map((match) => match[1]);
  ok(used.length > 0);
  for (const name of used) ok(scripts.includes(name), `missing script ${name}`);
});

test('the configuration tables list exactly the variables the loader reads', () => {
  const loader = readFileSync('src/server/config/load.ts', 'utf8');
  const read = [...new Set([...loader.matchAll(/\benv\.([A-Z][A-Z_]+)\b/g)].map((match) => match[1]))].sort();
  const listed = rows.map((row) => row.name);
  deepStrictEqual([...listed].sort(), read);
  deepStrictEqual(new Set(listed).size, listed.length);
  for (const name of listed) ok(new RegExp(`\\benv\\.${name}\\b`).test(code), `variable ${name} is not read`);
});

test('every configuration default in the README matches the loader', () => {
  const config = loadConfig({});
  const expected: Record<string, string | number | undefined> = {
    HOST: config.host,
    PORT: config.port,
    REPO_MASTER_DATA: '.cache/data/repo-master.db',
    REPO_MASTER_GIT_ROOT: '.cache/git',
    REPO_MASTER_WORKERS: config.workers,
    ORIGIN_SECRET: config.originSecret,
    REPO_MASTER_TRUST_PROXY: config.limits.trustProxy,
    LC_ALL: undefined,
    LC_CTYPE: undefined,
    LC_COLLATE: undefined,
    LANG: undefined,
    GITHUB_TOKEN: config.github.token,
    REPO_MASTER_FETCH_BASE: config.fetchBase,
    REPO_MASTER_FETCH_BYTES: config.fetch.maxBytes,
    REPO_MASTER_FETCH_FILES: config.fetch.maxFiles,
    REPO_MASTER_MAX_GIT_BYTES: config.imports.maxGitBytes,
    REPO_MASTER_MAX_REPOS: config.imports.maxRepositories,
    REPO_MASTER_ALLOWED_OWNERS: config.imports.allowedOwners.join(',') || undefined,
    REPO_MASTER_COLLECTION_LIMIT: config.imports.maxPerVisitor,
    REPO_MASTER_IMPORT_LIMIT: config.limits.importPerHour,
    REPO_MASTER_IMPORT_CONCURRENCY: config.queue.concurrency,
    REPO_MASTER_MERGE_CONCURRENCY: config.imports.mergeConcurrency,
    REPO_MASTER_VISITOR_IMPORTS: config.queue.importsPerVisitor,
    REPO_MASTER_VISITOR_INDEX_JOBS: config.queue.indexJobsPerVisitor,
    REPO_MASTER_IMPORT_TIME_MS: config.queue.repositoryMs,
    REPO_MASTER_MERGE_TIME_MS: config.queue.mergeMs,
    REPO_MASTER_TREE_FILES: config.tree.maxFiles,
    REPO_MASTER_TREE_TIME_MS: config.tree.timeMs,
    REPO_MASTER_MAP_NODES: config.tree.mapNodes,
    REPO_MASTER_INDEX_BYTES: config.index.maxBytes,
    REPO_MASTER_INDEX_CANDIDATES: config.index.maxCandidates,
    REPO_MASTER_SOURCE_FETCH_BYTES: config.index.sourceFetchBytes,
    SIE_API_KEY: config.sie.apiKey,
    SIE_BASE_URL: config.sie.baseUrl,
    SIE_RERANK_MODEL: config.sie.model,
    SIE_EMBED_MODEL: config.sie.embedModel,
    SIE_OVERVIEW_MODEL: config.sie.overviewModel,
    SIE_CHAT_MODEL: config.sie.chatModel,
    SIE_ROUTER_MODEL: config.sie.routerModel,
    SIE_GUARD_MODEL: config.sie.guardModel,
    SIE_REDACT_MODEL: config.sie.redactModel,
    SIE_CHAT_MAX_TOKENS: config.sie.chatMaxTokens,
    SIE_OVERVIEW_MAX_TOKENS: config.sie.overviewMaxTokens,
    SIE_DAILY_INPUT_TOKENS: config.sie.dailyInputTokens,
    SIE_DAILY_OUTPUT_TOKENS: config.sie.dailyOutputTokens,
    REPO_MASTER_EMBED_CHUNK_CAP: config.embeddings.chunkCap,
    REPO_MASTER_EMBED_DAILY_TOKENS: config.embeddings.dailyTokens,
    REPO_MASTER_EMBED_BATCH: config.embeddings.batchSize,
    REPO_MASTER_CHAT_LIMIT: config.limits.chatPerMinute,
    REPO_MASTER_CHAT_DAILY_LIMIT: config.limits.chatPerDay,
    REPO_MASTER_OVERVIEW_DAILY_LIMIT: config.limits.overviewPerDay,
    REPO_MASTER_SUMMARY_REPOSITORY_DAILY: config.summaries.perRepositoryDaily,
  };
  deepStrictEqual(rows.map((row) => row.name).sort(), Object.keys(expected).sort());
  for (const { name, fallback } of rows) {
    deepStrictEqual(fallback, expected[name] === undefined ? 'unset' : String(expected[name]), `default of ${name}`);
  }
});

test('the README stays general', () => {
  ok(!/demo|practice|hackathon|sample|mock/i.test(readme));
  ok(!/Rocket\.Chat|cli\/cli/i.test(readme));
});
