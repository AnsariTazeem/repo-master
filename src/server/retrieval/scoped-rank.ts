import { DatabaseSync } from 'node:sqlite';
import { posix } from 'node:path';
import type { EvidenceItem } from './evidence.ts';

export const rankerName = 'exact+bm25+graph';
export const defaultCandidateCap = 200;

/** Added to the normalized BM25 score of items on an evidenced impact path, by reverse hops. */
const graphBoost = (hops: number | undefined) => (hops === undefined ? 0 : hops <= 1 ? 0.3 : 0.15);
/** Exact matches add whole points; BM25 and the graph boost together stay below one point. */
const exactWeight = { symbol: 4, path: 3, text: 1 };
const exactScale = 10;

export interface RankScope {
  repository: string;
  /** Revisions the answer may cite; evidence from any other revision is excluded. */
  commits: string[];
  merge?: number;
}

export interface RankedEvidence {
  rank: number;
  score: number;
  item: EvidenceItem;
  signals: { exact: number; bm25: number; graph: number };
}

export interface RankResult {
  ranker: string;
  results: RankedEvidence[];
  /** Items that matched the question before the result limit applied. */
  matched: number;
  /** Items that passed the hard filters. */
  scoped: number;
  /** The items that passed the hard filters, whether or not they matched the question. */
  scopedItems: EvidenceItem[];
  /** True when more items passed the filters than the candidate cap lets the BM25 stage read. */
  capped: boolean;
}

const stopWords = new Set(
  'a an and are as at be by can do does for from has have how i if in into is it its of on or that the then there this to was what when where which who why will with without'.split(' '),
);

/** Lowercase words of a text, with camelCase, snake_case, dotted and path-separated identifiers split apart. */
export function splitWords(text: string): string[] {
  return text
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2')
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean);
}

const queryTerms = (question: string) => [...new Set(splitWords(question).filter((word) => word.length > 1 && !stopWords.has(word)))];

const ftsQuery = (terms: string[]) => terms.map((term) => `"${term}"`).join(' OR ');

const escapeRegExp = (text: string) => text.replace(/[$()*+.?[\\\]^{|}-]/g, '\\$&');

interface ExactQuery {
  identifiers: string[];
  paths: string[];
}

/**
 * Identifiers are tokens that look like code (camelCase, snake_case, dotted, with digits) or that name a
 * symbol of the evidence. Paths are tokens with a directory separator or a file extension.
 */
export function exactQuery(question: string, symbolNames: Set<string>): ExactQuery {
  const paths = [...new Set(question.match(/[\w@.-]+(?:\/[\w@.-]+)+|\b[\w-]+\.[A-Za-z]{1,5}\b/g) ?? [])]
    .map((token) => token.replace(/[.,;:]+$/, ''))
    .filter(Boolean);
  const words = question.match(/[A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)*/g) ?? [];
  const identifiers = new Set<string>();
  for (const word of words) {
    for (const candidate of [word, ...word.split('.')]) {
      const codeLike = /[a-z][A-Z]|[A-Z][a-z]+[A-Z]|_|\d/.test(candidate) || candidate.includes('.');
      if (candidate.length >= 3 && (codeLike || symbolNames.has(candidate))) identifiers.add(candidate);
    }
  }
  return { identifiers: [...identifiers].sort(), paths: paths.sort() };
}

function exactScore(item: EvidenceItem, query: ExactQuery) {
  let score = 0;
  const base = posix.basename(item.path);
  const stem = base.includes('.') ? base.slice(0, base.lastIndexOf('.')) : base;
  for (const identifier of query.identifiers) {
    if (item.symbols.some((symbol) => symbol === identifier || symbol.endsWith(`.${identifier}`))) score += exactWeight.symbol;
    if (stem === identifier || base === identifier) score += exactWeight.path;
    if (new RegExp(`(?<![\\w$])${escapeRegExp(identifier)}(?![\\w$])`).test(item.text)) score += exactWeight.text;
  }
  for (const path of query.paths) {
    if (item.path === path || item.path.endsWith(`/${path}`) || (!path.includes('/') && base === path)) score += exactWeight.path;
  }
  return score;
}

const compare = (left: string, right: string) => (left < right ? -1 : left > right ? 1 : 0);
const kindOrder: Record<EvidenceItem['kind'], number> = { hunk: 0, symbol: 1, neighbor: 2, test: 3 };

/**
 * Ranks evidence for a question. Hard filters (repository, revision, merge) are part of the SQL that feeds
 * the BM25 stage, so the candidate cap only ever trims in-scope items. Exact identifier and path matches
 * sort first, then BM25 over the scoped excerpts plus a boost for items on evidenced impact paths.
 */
export function rankScopedEvidence(
  evidence: readonly EvidenceItem[],
  question: string,
  scope: RankScope,
  { limit, candidateCap = defaultCandidateCap }: { limit: number; candidateCap?: number },
): RankResult {
  const db = new DatabaseSync(':memory:');
  try {
    db.exec(
      `CREATE VIRTUAL TABLE excerpts USING fts5(
        title, path, symbols, identifiers, body,
        item UNINDEXED, repository UNINDEXED, commit_id UNINDEXED, merge UNINDEXED,
        tokenize = 'unicode61'
      )`,
    );
    const insert = db.prepare(
      'INSERT INTO excerpts (title, path, symbols, identifiers, body, item, repository, commit_id, merge) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
    );
    const byId = new Map<string, EvidenceItem>();
    for (const item of evidence) {
      byId.set(item.id, item);
      const symbols = item.symbols.join(' ');
      insert.run(
        `${posix.basename(item.path)} ${symbols}`,
        item.path,
        symbols,
        splitWords(`${item.path} ${symbols}`).join(' '),
        item.text,
        item.id,
        item.repository,
        item.commit,
        item.merge ?? null,
      );
    }

    const commits = [...new Set(scope.commits)];
    const filter = `repository = ? AND commit_id IN (${commits.map(() => '?').join(', ') || "''"})${scope.merge === undefined ? '' : ' AND merge = ?'}`;
    const filterArgs = [scope.repository, ...commits, ...(scope.merge === undefined ? [] : [scope.merge])];

    const scopedRows = db.prepare(`SELECT item FROM excerpts WHERE ${filter}`).all(...filterArgs) as Array<{ item: string }>;
    const scoped = scopedRows.map((row) => byId.get(row.item)!).sort((left, right) => compare(left.id, right.id));

    const terms = queryTerms(question);
    const raw = new Map<string, number>();
    let capped = false;
    if (terms.length) {
      const rows = db
        .prepare(
          `SELECT item, bm25(excerpts) AS score FROM excerpts WHERE excerpts MATCH ? AND ${filter} ORDER BY score, item LIMIT ?`,
        )
        .all(ftsQuery(terms), ...filterArgs, candidateCap + 1) as Array<{ item: string; score: number }>;
      capped = rows.length > candidateCap;
      for (const row of rows.slice(0, candidateCap)) raw.set(row.item, -row.score);
    }
    const best = Math.max(0, ...raw.values());

    const query = exactQuery(question, new Set(scoped.flatMap((item) => item.symbols)));
    const ranked = scoped
      .map((item) => {
        const exact = exactScore(item, query);
        const bm25 = best > 0 ? (raw.get(item.id) ?? 0) / best : 0;
        const graph = item.onImpactPath ? graphBoost(item.hops) : 0;
        return { item, exact, bm25, graph, matched: exact > 0 || raw.has(item.id) };
      })
      .filter((entry) => entry.matched)
      .map((entry) => ({ ...entry, score: entry.exact * exactScale + entry.bm25 + entry.graph }))
      .sort(
        (left, right) =>
          right.score - left.score ||
          kindOrder[left.item.kind] - kindOrder[right.item.kind] ||
          compare(left.item.path, right.item.path) ||
          left.item.startLine - right.item.startLine ||
          compare(left.item.id, right.item.id),
      );

    return {
      ranker: rankerName,
      matched: ranked.length,
      scoped: scoped.length,
      scopedItems: scoped,
      capped,
      results: ranked.slice(0, limit).map((entry, index) => ({
        rank: index + 1,
        score: Math.round(entry.score * 1e6) / 1e6,
        item: entry.item,
        signals: {
          exact: entry.exact,
          bm25: Math.round(entry.bm25 * 1e6) / 1e6,
          graph: entry.graph,
        },
      })),
    };
  } finally {
    db.close();
  }
}
