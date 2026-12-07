import { deepStrictEqual, ok, strictEqual } from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import type { EvidenceItem } from '../src/server/retrieval/evidence.ts';
import { rankScopedEvidence, rankerName } from '../src/server/retrieval/scoped-rank.ts';

const commitA = 'a'.repeat(40);
const commitB = 'b'.repeat(40);
const commitC = 'c'.repeat(40);

let counter = 0;
function item(fields: Partial<EvidenceItem> & { text: string }): EvidenceItem {
  const n = ++counter;
  return {
    id: `ev_${String(n).padStart(4, '0')}`,
    kind: 'hunk',
    roles: ['hunk'],
    repository: 'acme/app',
    merge: 1,
    commit: commitB,
    path: `src/file${n}.ts`,
    startLine: 1,
    endLine: 3,
    symbols: [],
    onImpactPath: false,
    ...fields,
  };
}

const scope = { repository: 'acme/app', commits: [commitA, commitB], merge: 1 };

test('FTS5 with BM25 is available in node:sqlite', () => {
  const db = new DatabaseSync(':memory:');
  db.exec('CREATE VIRTUAL TABLE t USING fts5(body)');
  db.exec("INSERT INTO t (body) VALUES ('retry the open room call'), ('render a skeleton')");
  const rows = db.prepare('SELECT body, bm25(t) AS score FROM t WHERE t MATCH ? ORDER BY score').all('"retry"') as Array<{ body: string; score: number }>;
  strictEqual(rows.length, 1);
  ok(rows[0].score < 0);
  db.close();
});

test('puts exact identifier and path matches before lexical matches', () => {
  const lexical = item({ text: 'open the room again and again, open open room room', path: 'src/lexical.ts' });
  const identifier = item({ text: 'const x = openRoomOnce();', path: 'src/other.ts' });
  const symbol = item({ text: 'function useOpenRoom() {}', symbols: ['useOpenRoom'], kind: 'symbol', roles: ['symbol'], path: 'src/hooks.ts' });
  const byPath = item({ text: 'nothing relevant here', path: 'src/views/RoomRoute.tsx' });
  const result = rankScopedEvidence([lexical, identifier, symbol, byPath], 'How does useOpenRoom open the room in RoomRoute.tsx?', scope, { limit: 10 });
  strictEqual(result.ranker, rankerName);
  const order = result.results.map((entry) => entry.item.id);
  deepStrictEqual(order.slice(0, 2).sort(), [symbol.id, byPath.id].sort());
  ok(order.includes(lexical.id));
  ok(result.results[0].signals.exact > 0 && result.results.at(-1)!.signals.exact === 0);
});

test('boosts items on an evidenced impact path among lexically similar items', () => {
  const plain = item({ text: 'retry failed rooms', path: 'src/a.ts' });
  const onPath = item({ text: 'retry failed rooms', path: 'src/b.ts', kind: 'neighbor', roles: ['neighbor'], onImpactPath: true, hops: 1 });
  const result = rankScopedEvidence([plain, onPath], 'retry failed rooms', scope, { limit: 5 });
  strictEqual(result.results[0].item.id, onPath.id);
  ok(result.results[0].signals.graph > 0 && result.results[1].signals.graph === 0);
});

test('never returns evidence from another repository, revision or merge, even under a tight candidate cap', () => {
  const inScope = item({ text: 'retry once', path: 'src/in.ts' });
  const foreign = [
    ...Array.from({ length: 5 }, () => item({ text: 'retry retry retry retry retry', commit: commitC, merge: 2 })),
    item({ text: 'retry retry retry retry', repository: 'acme/other' }),
    item({ text: 'retry retry retry retry', merge: 2 }),
  ];
  const result = rankScopedEvidence([...foreign, inScope], 'retry', scope, { limit: 10, candidateCap: 1 });
  deepStrictEqual(result.results.map((entry) => entry.item.id), [inScope.id]);
  strictEqual(result.scoped, 1);

  const open = rankScopedEvidence([...foreign, inScope], 'retry', { repository: 'acme/app', commits: [commitC] }, { limit: 10 });
  ok(open.results.length === 5 && open.results.every((entry) => entry.item.commit === commitC));
});

test('returns unique IDs and the same order for any input order', () => {
  const items = Array.from({ length: 12 }, (_, index) => item({ text: `retry the call number ${index % 3}`, path: `src/same${index % 4}.ts`, startLine: index }));
  const question = 'retry the call';
  const first = rankScopedEvidence(items, question, scope, { limit: 12 });
  const second = rankScopedEvidence([...items].reverse(), question, scope, { limit: 12 });
  const ids = first.results.map((entry) => entry.item.id);
  strictEqual(new Set(ids).size, ids.length);
  deepStrictEqual(second.results.map((entry) => [entry.item.id, entry.score]), first.results.map((entry) => [entry.item.id, entry.score]));
  deepStrictEqual(first.results.map((entry) => entry.rank), ids.map((_, index) => index + 1));
});

test('returns nothing for a question without matches and honors the limit', () => {
  const items = [item({ text: 'alpha beta' }), item({ text: 'alpha gamma' })];
  strictEqual(rankScopedEvidence(items, 'zebra', scope, { limit: 5 }).results.length, 0);
  strictEqual(rankScopedEvidence(items, 'alpha', scope, { limit: 1 }).results.length, 1);
  strictEqual(rankScopedEvidence(items, 'alpha', scope, { limit: 1 }).matched, 2);
});
