import { retrievalLimits } from './retrieve.ts';

/** Splits `owner/name`; returns undefined for anything else. */
export function parseRepositoryName(value: unknown): { owner: string; name: string } | undefined {
  const [owner, name, ...rest] = typeof value === 'string' ? value.split('/') : [];
  return owner && name && !rest.length ? { owner, name } : undefined;
}

/** True for a non-blank question within the length limit. */
export const isQuestion = (value: unknown): value is string =>
  typeof value === 'string' && !!value.trim() && value.length <= retrievalLimits.maxQuestionLength;

export const questionError = `A question of at most ${retrievalLimits.maxQuestionLength} characters is required`;
export const rankerError = 'The ranker must be baseline, sie or auto';
