import { retrievalLimits } from './retrieve.ts';

/** Splits `owner/name`; returns undefined for anything else. */
export function parseRepositoryName(value: unknown): { owner: string; name: string } | undefined {
  const [owner, name, ...rest] = typeof value === 'string' && value.length <= maxRepositoryNameLength ? value.split('/') : [];
  return owner && name && !rest.length ? { owner, name } : undefined;
}

const maxRepositoryNameLength = 140;
const revisionPattern = /^[A-Za-z0-9][A-Za-z0-9._\/-]{0,199}$/;

/** True for a commit ID or ref name of a plausible shape; it never starts with a dash. */
export const isRevision = (value: unknown): value is string => typeof value === 'string' && revisionPattern.test(value);

/** True for a positive whole pull request number. */
export const isMergeNumber = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value > 0;

/** True for a non-blank question within the length limit. */
export const isQuestion = (value: unknown): value is string =>
  typeof value === 'string' && !!value.trim() && value.length <= retrievalLimits.maxQuestionLength;

export const questionError = `A question of at most ${retrievalLimits.maxQuestionLength} characters is required`;
export const rankerError = 'The ranker must be baseline, sie or auto';
