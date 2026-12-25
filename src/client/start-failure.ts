import { failureMessage, formatWait } from './limits.ts';

export type StartFailureKind = 'not-found' | 'private' | 'pull-request' | 'rate-limit' | 'size-limit' | 'other';

export interface StartFailure {
  kind: StartFailureKind;
  title: string;
  detail: string;
}

const verificationQuota = 'GitHub reached its request limit while verifying public access.';
const unverifiedPublicAccess = 'GitHub could not confirm that the repository is public.';

/** Keep a visibility-check outage distinct from quota exhaustion and honor its retry delay. */
export function repositoryFailureMessage(status: number, retryAfter: string | null, error: string | undefined): string {
  if (status === 429 && typeof error === 'string' && error.includes('verify the repository is public')) {
    return failureMessage(status, retryAfter, verificationQuota, verificationQuota);
  }
  if (status === 503 && typeof error === 'string' && error.startsWith(unverifiedPublicAccess) && retryAfter && /^\d{1,9}$/.test(retryAfter)) {
    return `${unverifiedPublicAccess} Try again in ${formatWait(Number(retryAfter))}.`;
  }
  return failureMessage(status, retryAfter, error, `The repository could not be added (${status}).`);
}

/** Turns the text of a failed add or import into a headline and advice a person can act on. */
export function classifyStartFailure(message: string | undefined, pullNumber?: number): StartFailure {
  const text = message?.trim() || 'The repository could not be opened.';
  if (text.startsWith(verificationQuota)) {
    return { kind: 'rate-limit', title: 'Could not verify public access', detail: text };
  }
  if (text.startsWith(unverifiedPublicAccess)) {
    return { kind: 'other', title: 'Could not verify public access', detail: text };
  }
  if (/rate limit|too many|try again (in|later)/i.test(text)) {
    return { kind: 'rate-limit', title: 'GitHub or this service is rate limiting requests', detail: `${text} Wait a moment, then retry.` };
  }
  // Targeted opens can fail for the PR even when the repository itself exists.
  if (pullNumber !== undefined && /pull request|PR #\d+/i.test(text)) {
    return { kind: 'pull-request', title: `Could not open PR #${pullNumber}`, detail: text };
  }
  if (/private|must be public|permission|forbidden/i.test(text) && !/not found/i.test(text)) {
    return { kind: 'private', title: 'This repository is private', detail: 'Only public GitHub repositories can be opened.' };
  }
  if (/not found/i.test(text)) {
    return {
      kind: 'not-found',
      title: 'Repository not found',
      detail: 'Check the owner and name. If the repository is private, it cannot be opened because only public repositories are supported.',
    };
  }
  if (/too large|larger than|size limit|exceeds|too big|at most/i.test(text)) {
    return { kind: 'size-limit', title: 'This repository is too large to import', detail: text };
  }
  return { kind: 'other', title: 'The repository could not be opened', detail: text };
}
