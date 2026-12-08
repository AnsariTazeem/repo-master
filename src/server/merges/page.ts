import { AppError } from '../errors.ts';
import type { MergeRecord } from '../repositories/index.ts';

export const defaultPageSize = 30;
export const maxPageSize = 100;
/** Shorter text is matched against numbers, titles and authors only. */
const minRevisionSearch = 6;

export interface PageQuery {
  cursor?: unknown;
  limit?: unknown;
  q?: unknown;
}

export interface MergePage {
  merges: MergeRecord[];
  /** Pass as `cursor` to read the next page; null on the last page. */
  nextCursor: string | null;
}

export class PageError extends AppError {
  constructor(message: string) {
    super('invalid', message);
  }
}

/** True when the request asks for a bounded, searchable page rather than the full list. */
export const isPaged = ({ cursor, limit, q }: PageQuery) => cursor !== undefined || limit !== undefined || q !== undefined;

type Position = { mergedAt: string; number: number };

const positionOf = (merge: MergeRecord): Position => ({ mergedAt: merge.mergedAt ?? '', number: merge.number });
/** Newest first: later merge time, then higher number. */
const newestFirst = (a: Position, b: Position) => b.mergedAt.localeCompare(a.mergedAt) || b.number - a.number;

const encodeCursor = (position: Position) => Buffer.from(`${position.number}|${position.mergedAt}`).toString('base64url');

function decodeCursor(value: unknown): Position {
  if (typeof value !== 'string' || !value) throw new PageError('The cursor is not valid');
  const text = Buffer.from(value, 'base64url').toString();
  const split = text.indexOf('|');
  const number = Number(text.slice(0, split));
  if (split < 1 || !Number.isSafeInteger(number) || number < 1) throw new PageError('The cursor is not valid');
  return { number, mergedAt: text.slice(split + 1) };
}

function parseLimit(value: unknown) {
  if (value === undefined) return defaultPageSize;
  if (typeof value !== 'string' || !/^[1-9]\d*$/.test(value)) throw new PageError('The limit must be a positive whole number');
  return Math.min(Number(value), maxPageSize);
}

/** Matches PR number text (`#123` matches that number exactly), title or author text, or the start of a pinned revision. */
export function matchesSearch(merge: MergeRecord, text: string) {
  const trimmed = text.trim().toLowerCase();
  if (/^#\d+$/.test(trimmed)) return merge.number === Number(trimmed.slice(1));
  const needle = trimmed.replace(/^#/, '');
  if (!needle) return true;
  return (
    String(merge.number).includes(needle) ||
    (merge.title?.toLowerCase().includes(needle) ?? false) ||
    (merge.author?.toLowerCase().includes(needle) ?? false) ||
    (needle.length >= minRevisionSearch && (merge.before.toLowerCase().startsWith(needle) || merge.landed.toLowerCase().startsWith(needle)))
  );
}

export function pageMerges(merges: readonly MergeRecord[], query: PageQuery): MergePage {
  const limit = parseLimit(query.limit);
  if (query.q !== undefined && typeof query.q !== 'string') throw new PageError('The search text must be a single value');
  const text = typeof query.q === 'string' ? query.q : '';
  const after = query.cursor === undefined ? undefined : decodeCursor(query.cursor);
  const ordered = merges
    .filter((merge) => matchesSearch(merge, text))
    .sort((a, b) => newestFirst(positionOf(a), positionOf(b)));
  const rest = after ? ordered.filter((merge) => newestFirst(after, positionOf(merge)) < 0) : ordered;
  const page = rest.slice(0, limit);
  return { merges: page, nextCursor: rest.length > limit ? encodeCursor(positionOf(page[page.length - 1])) : null };
}
