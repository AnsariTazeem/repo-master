export const shortHead = (revision: string) => revision.slice(0, 7);

/** What the Explorer lists: the recorded revision of the repository, or the landed files of the selected PR. */
export function explorerHeading(source: { merge?: number; branch: string; head?: string; landed?: string; submitted?: boolean }): string {
  if (source.merge) {
    const label = source.submitted ? 'submitted head' : 'landed revision';
    return `PR #${source.merge} ${label}${source.landed ? ` @ ${shortHead(source.landed)}` : ''}`;
  }
  return source.head ? `${source.branch} @ ${shortHead(source.head)}` : source.branch;
}

/** The newest recorded merge's landed commit, used as a recorded revision for older imports. */
export const headRevision = (merges: readonly { landed: string; status?: string }[]): string | undefined =>
  merges.find((merge) => merge.status === undefined || merge.status === 'ready' || merge.status === 'partial')?.landed;
