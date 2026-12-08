import { deepStrictEqual } from 'node:assert/strict';
import { test } from 'node:test';
import { buildRevisionPool } from '../src/server/retrieval/evidence.ts';
import { openStore } from '../src/server/store/store.ts';

const base = { repository: 'acme/app', question: 'Where does the upload retry?' };

test('a revision pool is unavailable for a malformed revision', async () => {
  const result = await buildRevisionPool({ ...base, revision: 'main', repositoryPath: '/tmp/none' });
  deepStrictEqual(result, { state: 'unavailable', reason: 'The revision must be a full lowercase commit ID' });
});

test('a revision pool is unavailable for a revision that was not indexed', async (context) => {
  const store = openStore(':memory:', []);
  context.after(() => store.close());
  const result = await buildRevisionPool({ ...base, graph: store.graph, revision: 'a'.repeat(40), repositoryPath: '/tmp/none' });
  deepStrictEqual(result, { state: 'unavailable', reason: 'This revision has not been indexed.' });
});

test('a revision pool caps each excerpt at the shared excerpt limit', async (context) => {
  const { mkdtempSync, mkdirSync, writeFileSync, rmSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { execFileSync } = await import('node:child_process');
  const { indexRevision } = await import('../src/server/indexing/index-revision.ts');
  const { poolLimits } = await import('../src/server/retrieval/evidence.ts');
  const dir = mkdtempSync(join(tmpdir(), 'repo-master-pool-'));
  context.after(() => rmSync(dir, { recursive: true, force: true }));
  const git = (...args: string[]) =>
    execFileSync('git', ['-c', 'commit.gpgsign=false', '-C', dir, ...args], { encoding: 'utf8', env: { ...process.env, GIT_CONFIG_COUNT: '0' } }).trim();
  git('init', '-q');
  mkdirSync(join(dir, 'src'));
  const body = Array.from({ length: 100 }, (_, index) => `  total += ${index};`).join('\n');
  writeFileSync(join(dir, 'src/long.ts'), `export function longUpload() {\n  let total = 0;\n${body}\n  return total;\n}\n`);
  git('add', '-A');
  git('commit', '-q', '-m', 'initial');
  const commit = git('rev-parse', 'HEAD');
  const store = openStore(':memory:', []);
  context.after(() => store.close());
  await indexRevision({ graph: store.graph, repositoryPath: dir, repository: 'acme/app', commit });
  const result = await buildRevisionPool({ ...base, graph: store.graph, revision: commit, repositoryPath: dir, question: 'longUpload' });
  if (result.state !== 'available') throw new Error('expected an available pool');
  const item = result.items[0];
  deepStrictEqual([item.kind, item.symbols, item.commit, item.merge], ['symbol', ['longUpload'], commit, undefined]);
  deepStrictEqual(item.endLine - item.startLine + 1, poolLimits.excerptLines);
});
