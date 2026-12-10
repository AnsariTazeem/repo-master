import { createHash } from 'node:crypto';
import type { EmbeddingUnit } from './types.ts';

export const chunkLimits = {
  /** Lines of one file chunk. */
  chunkLines: 40,
  /** Longest symbol span embedded, in lines. */
  symbolLines: 60,
  /** Most characters of one text sent to the model. */
  textChars: 6000,
};

export const contentHash = (text: string) => createHash('sha256').update(text).digest('hex');

/** The text that is embedded for a span: its path, optional name, and its lines. */
export const unitText = (path: string, lines: string[], name?: string) =>
  `${path}\n${name ? `${name}\n` : ''}${lines.join('\n')}`.slice(0, chunkLimits.textChars);

type SpanUnit = Pick<EmbeddingUnit, 'startLine' | 'endLine' | 'kind' | 'nodeId' | 'name' | 'hash'> & { text: string };

/**
 * Splits a file into consecutive windows of `chunkLines` lines. Windows with no code are skipped, so a run of
 * blank lines never becomes a unit. Line numbers are 1-based and inclusive.
 */
export function chunkFile(path: string, lines: string[], size = chunkLimits.chunkLines): SpanUnit[] {
  const units: SpanUnit[] = [];
  for (let start = 0; start < lines.length; start += size) {
    const window = lines.slice(start, start + size);
    if (!window.some((line) => line.trim())) continue;
    const text = unitText(path, window);
    units.push({ startLine: start + 1, endLine: start + window.length, kind: 'chunk', hash: contentHash(text), text });
  }
  return units;
}

/** One unit for a symbol, clipped to `symbolLines` like the excerpt that evidence shows for it. */
export function symbolUnit(
  path: string,
  lines: string[],
  symbol: { id: string; name: string; startLine: number; endLine: number },
): SpanUnit | undefined {
  const endLine = Math.min(symbol.endLine, symbol.startLine + chunkLimits.symbolLines - 1, lines.length);
  if (symbol.startLine < 1 || symbol.startLine > endLine) return undefined;
  const text = unitText(path, lines.slice(symbol.startLine - 1, endLine), symbol.name);
  return { startLine: symbol.startLine, endLine, kind: 'symbol', nodeId: symbol.id, name: symbol.name, hash: contentHash(text), text };
}
