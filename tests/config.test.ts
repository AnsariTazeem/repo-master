import { deepStrictEqual, ok, strictEqual, throws } from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { ConfigError, defaultWorkerCount, loadConfig } from '../src/server/config/index.ts';

const sourceFiles = (dir: string): string[] =>
  readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    return entry.isDirectory() ? sourceFiles(path) : path.endsWith('.ts') ? [path] : [];
  });

test('only the config module reads the process environment', () => {
  const offenders = [...sourceFiles('src'), ...sourceFiles('scripts')]
    .filter((file) => !file.startsWith(join('src', 'server', 'config') + '/'))
    .filter((file) => /process\.env\b/.test(readFileSync(file, 'utf8')));
  deepStrictEqual(offenders, []);
});

test('defaults apply to an empty environment', () => {
  const config = loadConfig({});
  strictEqual(config.host, '127.0.0.1');
  strictEqual(config.port, 3001);
  strictEqual(config.databasePath, resolve('.cache/data/repo-master.db'));
  strictEqual(config.gitRoot, resolve('.cache/git'));
  strictEqual(config.workers, defaultWorkerCount);
  deepStrictEqual(config.fetch, { maxBytes: 64 * 1024 * 1024, maxFiles: 4000 });
  deepStrictEqual(config.limits, { importPerHour: 20, chatPerMinute: 30, chatPerDay: 200, overviewPerDay: 40, trustProxy: undefined });
  deepStrictEqual(config.imports, { maxGitBytes: 20 * 1024 ** 3, maxRepositories: 50, allowedOwners: [], maxPerVisitor: 20, mergeConcurrency: 4 });
  strictEqual(config.sie.apiKey, undefined);
});

test('semantic search settings have defaults and accept overrides', () => {
  const defaults = loadConfig({});
  strictEqual(defaults.sie.embedModel, 'BAAI/bge-m3');
  deepStrictEqual(defaults.embeddings, { chunkCap: 300, batchSize: 16, dailyTokens: 200_000 });
  const custom = loadConfig({ SIE_EMBED_MODEL: ' other/model ', REPO_MASTER_EMBED_CHUNK_CAP: '50', REPO_MASTER_EMBED_BATCH: '9999', REPO_MASTER_EMBED_DAILY_TOKENS: '1000', REPO_MASTER_CHAT_DAILY_LIMIT: '5', REPO_MASTER_OVERVIEW_DAILY_LIMIT: '2' });
  strictEqual(custom.sie.embedModel, 'other/model');
  deepStrictEqual(custom.embeddings, { chunkCap: 50, batchSize: 128, dailyTokens: 1000 });
  strictEqual(custom.limits.chatPerDay, 5);
  strictEqual(custom.limits.overviewPerDay, 2);
});

test('values are parsed and invalid ones fall back or are rejected', () => {
  const config = loadConfig({
    PORT: '4000',
    REPO_MASTER_WORKERS: '99',
    REPO_MASTER_ALLOWED_OWNERS: ' Acme , tools ',
    REPO_MASTER_FETCH_FILES: 'lots',
    REPO_MASTER_TRUST_PROXY: 'true',
    SIE_API_KEY: '  key  ',
    SIE_BASE_URL: 'https://example.test///',
  });
  strictEqual(config.port, 4000);
  strictEqual(config.workers, 8);
  deepStrictEqual(config.imports.allowedOwners, ['acme', 'tools']);
  strictEqual(config.fetch.maxFiles, 4000);
  strictEqual(config.limits.trustProxy, 'x-forwarded-for');
  strictEqual(config.sie.apiKey, 'key');
  strictEqual(config.sie.baseUrl, 'https://example.test');
  throws(() => loadConfig({ PORT: 'abc' }), ConfigError);
  throws(() => loadConfig({ PORT: '70000' }), ConfigError);
  ok(loadConfig({ PORT: '0' }).port === 0);
});
