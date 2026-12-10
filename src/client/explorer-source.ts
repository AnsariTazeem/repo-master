export const shortHead = (revision: string) => revision.slice(0, 7);

/** What the Explorer lists: the default branch head, or the landed files of the selected PR. */
export function explorerHeading(source: { merge?: number; branch: string; head?: string; landed?: string }): string {
  if (source.merge) return source.landed ? `PR #${source.merge} landed revision @ ${shortHead(source.landed)}` : `PR #${source.merge} landed revision`;
  return source.head ? `${source.branch} @ ${shortHead(source.head)}` : source.branch;
}

/** The newest recorded merge's landed commit, which is the default branch head the import knows about. */
export const headRevision = (merges: readonly { landed: string; status?: string }[]): string | undefined =>
  merges.find((merge) => merge.status === undefined || merge.status === 'ready' || merge.status === 'partial')?.landed;
