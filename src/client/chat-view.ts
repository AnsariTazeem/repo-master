import { RequestFailure } from './limits.ts';
import type { Citation } from '../server/chat/answer.ts';
import type { ImpactSelection } from './impact-graph.ts';
import { renderedCitationIds, type Block } from './markdown.ts';
import type { ThreadMessage } from './chat-thread.ts';

/** Selects available citations from the same tree rendered in the answer, retaining evidence fallback. */
export function citationsForAnswer<T extends Pick<Citation, 'id'>>(blocks: readonly Block[], citations: readonly T[], mode: ThreadMessage['mode']): T[] {
  const ids = renderedCitationIds(blocks);
  const used = citations.filter((citation) => ids.has(citation.id));
  return used.length || mode === 'model' ? used : citations.slice(0, 6);
}

/** `path:12-30 @ 1a2b3c4`, or `path:12 @ 1a2b3c4` for one line. */
export const citationLabel = (citation: Pick<Citation, 'path' | 'startLine' | 'endLine' | 'shortRevision'>) =>
  `${citation.path}:${citation.startLine}${citation.endLine > citation.startLine ? `-${citation.endLine}` : ''} @ ${citation.shortRevision}`;

/** Links to the exact Git revision and line range used by the answer. */
export function citationSourceUrl(repository: string, citation: Pick<Citation, 'path' | 'revision' | 'startLine' | 'endLine'>): string {
  const encodePath = (path: string) => path.split('/').map(encodeURIComponent).join('/');
  const lines = `L${citation.startLine}${citation.endLine > citation.startLine ? `-L${citation.endLine}` : ''}`;
  return `https://github.com/${encodePath(repository)}/blob/${encodeURIComponent(citation.revision)}/${encodePath(citation.path)}#${lines}`;
}

/** The impact selection that focuses the map on a cited path, or undefined when the citation is off every impact path. */
export function citationImpact(citation: Pick<Citation, 'impact'>): ImpactSelection | undefined {
  const { impact } = citation;
  if (!impact) return undefined;
  return { endpoint: impact.endpoint, ...(impact.dependent ? { dependent: impact.dependent } : {}) };
}

/** Sentence text without its `[n]` citation markers; the citations are shown as links instead. */
export const stripCitationMarkers = (text: string) => text.replace(/\s*(?:\[\d+\])+\s*$/, '').trim();

export function submitsOnKey(key: string, shiftKey: boolean, composing: boolean): boolean {
  return key === 'Enter' && !shiftKey && !composing;
}

/** The text shown for a failed question: the server's message when it gave one (such as a rate limit), else undefined. */
export function errorMessage(error: unknown): string | undefined {
  return error instanceof RequestFailure && error.message ? error.message : undefined;
}

export interface TextSegment {
  text: string;
  code: boolean;
}

/** Splits text on `backtick` spans so code can be shown in monospace; an unmatched backtick stays plain text. */
export function inlineSegments(text: string): TextSegment[] {
  const segments: TextSegment[] = [];
  let rest = text;
  for (;;) {
    const open = rest.indexOf('`');
    const close = open < 0 ? -1 : rest.indexOf('`', open + 1);
    if (close < 0) break;
    if (open > 0) segments.push({ text: rest.slice(0, open), code: false });
    if (close > open + 1) segments.push({ text: rest.slice(open + 1, close), code: true });
    rest = rest.slice(close + 1);
  }
  if (rest) segments.push({ text: rest, code: false });
  return segments;
}
