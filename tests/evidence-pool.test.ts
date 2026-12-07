import { deepStrictEqual, ok, strictEqual } from 'node:assert/strict';
import { test } from 'node:test';
import { buildEvidencePool, poolLimits, type EvidencePool } from '../src/server/retrieval/evidence.ts';
import { openStore } from '../src/server/store/store.ts';
import { createMergeRepo } from './support/merge-repo.ts';

const util = 'export function helper() {\n  return 1;\n}\n\nexport function other() {\n  return 2;\n}\n';
const base = {
  'lib/util.ts': util,
  'ui/Card.tsx': "import { helper } from '../lib/util';\nexport function Card() {\n  return helper();\n}\n",
  'ui/Page.tsx': "import { Card } from './Card';\nexport function Page() {\n  return <Card />;\n}\n",
  'lib/util.test.ts': "import { helper } from './util';\nexport function checkHelper() {\n  return helper() === 1;\n}\n",
  'docs/guide.md': '# Guide\n',
};
const changed = { ...base, 'lib/util.ts': util.replace('return 1;', 'return 11;'), 'docs/guide.md': '# Guide\n\nMore details.\n' };

async function pool(context: Parameters<typeof createMergeRepo>[0], withGraph = true) {
  const repo = createMergeRepo(context, base, changed);
  const store = openStore(':memory:', []);
  context.after(() => store.close());
  const repository = repo.repository([[7, 0, 1]]);
  const result = await buildEvidencePool(repository, repository.merges[0], { gitRoot: repo.root, graph: withGraph ? store.graph : undefined });
  ok(!('unavailable' in result), JSON.stringify(result));
  return { result: result as EvidencePool, repo };
}

test('collects hunks, symbols, graph neighbors and tests pinned to the merge revisions', async (context) => {
  const { result, repo } = await pool(context);
  const at = (path: string) => result.items.filter((item) => item.path === path);

  const hunk = at('lib/util.ts').find((item) => item.roles.includes('hunk'))!;
  ok(hunk.text.includes('return 11;'));
  strictEqual(hunk.commit, repo.commits[1]);
  strictEqual(hunk.repository, 'acme/app');

  const symbol = at('lib/util.ts').find((item) => item.symbols.includes('helper') && item.roles.includes('symbol'))!;
  ok(symbol.onImpactPath && symbol.hops === 0);
  ok(at('lib/util.ts').some((item) => item.symbols.includes('other') && !item.onImpactPath));

  const card = at('ui/Card.tsx').filter((item) => item.roles.includes('neighbor'));
  ok(card.length > 0 && card.every((item) => item.onImpactPath && item.hops === 1));
  ok(at('ui/Page.tsx').some((item) => item.roles.includes('neighbor') && item.hops === 2));

  const test = at('lib/util.test.ts');
  ok(test.some((item) => item.roles.includes('test') && item.text.includes('helper()')));
  ok(at('docs/guide.md').some((item) => item.text.includes('More details.')));
});

test('keeps excerpts bounded, IDs unique and the order stable', async (context) => {
  const { result } = await pool(context);
  strictEqual(new Set(result.items.map((item) => item.id)).size, result.items.length);
  for (const item of result.items) {
    ok(item.endLine - item.startLine + 1 <= poolLimits.symbolLines);
    strictEqual(item.text.split('\n').length, item.endLine - item.startLine + 1);
    ok(item.commit === result.commits.before || item.commit === result.commits.landed);
  }
  const again = (await pool(context)).result;
  deepStrictEqual(again.items.map((item) => `${item.kind}:${item.path}:${item.startLine}`), result.items.map((item) => `${item.kind}:${item.path}:${item.startLine}`));
});

test('falls back to hunks and says so when no graph index is available', async (context) => {
  const { result } = await pool(context, false);
  ok(result.items.length > 0 && result.items.every((item) => item.roles.every((role) => role === 'hunk' || role === 'test')));
  ok(result.notes.some((note) => note.kind === 'unavailable-index'));
});

test('reports missing local Git data', async (context) => {
  const repo = createMergeRepo(context, base, changed);
  const repository = repo.repository([[7, 0, 1]]);
  const result = await buildEvidencePool(repository, repository.merges[0], { gitRoot: `${repo.root}/missing` });
  ok('unavailable' in result);
});

test('notes that tests could not be searched when the search fails', async (context) => {
  const repo = createMergeRepo(context, base, changed);
  const store = openStore(':memory:', []);
  context.after(() => store.close());
  const repository = repo.repository([[7, 0, 1]]);
  const failing = async () => {
    throw Object.assign(new Error('timed out'), { killed: true });
  };
  const result = await buildEvidencePool(repository, repository.merges[0], { gitRoot: repo.root, graph: store.graph, testSearchGit: failing });
  ok(!('unavailable' in result));
  const pool = result as EvidencePool;
  ok(pool.notes.some((note) => note.kind === 'tests' && note.detail === 'Tests that reference changed symbols could not be searched.'));
});
