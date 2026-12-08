import { RequestFailure } from './limits.ts';
import type { Citation } from '../server/chat/answer.ts';
import type { ImpactSelection } from './impact-graph.ts';

/** `path:12-30 @ 1a2b3c4`, or `path:12 @ 1a2b3c4` for one line. */
export const citationLabel = (citation: Pick<Citation, 'path' | 'startLine' | 'endLine' | 'shortRevision'>) =>
  `${citation.path}:${citation.startLine}${citation.endLine > citation.startLine ? `-${citation.endLine}` : ''} @ ${citation.shortRevision}`;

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
