export type StartFailureKind = 'not-found' | 'private' | 'pull-request' | 'rate-limit' | 'size-limit' | 'other';

export interface StartFailure {
  kind: StartFailureKind;
  title: string;
  detail: string;
}

/** Turns the text of a failed add or import into a headline and advice a person can act on. */
export function classifyStartFailure(message: string | undefined, pullNumber?: number): StartFailure {
  const text = message?.trim() || 'The repository could not be opened.';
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
