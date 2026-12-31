import { AppError, type ErrorCode } from '../errors.ts';

export interface RepositoryRef {
  owner: string;
  name: string;
}

/** A request the caller can correct or retry; `code` selects the HTTP status. */
export class RequestError extends AppError {
  constructor(message: string, code: ErrorCode = 'invalid') {
    super(code, message);
  }
}

const ownerPattern = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/;
const namePattern = /^[A-Za-z0-9._-]{1,100}$/;
const urlPattern = /^https:\/\/github\.com\/([^/?#\s]+)\/([^/?#\s]+)$/;
const branchPattern = /^[A-Za-z0-9._\/-]{1,200}$/;

/** The same owner and repository names are accepted in GitHub URLs and public workspace addresses. */
export const isRepositoryNamePair = (owner: string, name: string): boolean =>
  ownerPattern.test(owner) && namePattern.test(name) && name !== '.' && name !== '..' && !name.endsWith('.git');

/** Accepts only `https://github.com/<owner>/<name>`; anything else is rejected. */
export function parseRepositoryUrl(value: unknown): RepositoryRef {
  const match = typeof value === 'string' ? urlPattern.exec(value.trim()) : null;
  if (!match) throw new RequestError('Enter a repository URL like https://github.com/owner/name.');
  const [, owner, name] = match;
  if (!isRepositoryNamePair(owner, name)) {
    throw new RequestError('Enter a repository URL like https://github.com/owner/name.');
  }
  return { owner, name };
}

/**
 * Validates an already observed literal suffix of refs/heads/. Unlike the
 * explicit-input parser, this accepts valid Unicode and punctuation in a
 * provider-observed branch; it never expands revision shorthand.
 */
export function isLiteralBranch(value:unknown): value is string {
  if(typeof value!=='string'||!value||
    /[\x00-\x20\x7f~^:?*\[\\]/.test(value)||/[\uD800-\uDFFF]/u.test(value)||
    value.includes('..')||value.includes('@{')||value.endsWith('.'))return false;
  return value.split('/').every(part=>!!part&&!part.startsWith('.')&&!part.endsWith('.lock'));
}

export function parseBranch(value: unknown): string | undefined {
  if (value === undefined || value === null || value === '') return undefined;
  if (
    typeof value !== 'string' ||
    !branchPattern.test(value) ||
    value.startsWith('-') ||
    value.startsWith('/') ||
    value.endsWith('/') ||
    value.endsWith('.lock') ||
    value.includes('..') ||
    value.includes('//')
  ) {
    throw new RequestError('The branch name is not valid.');
  }
  return value;
}
