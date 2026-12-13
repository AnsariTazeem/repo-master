// Decides which file contents a merge needs and fetches only those: the changed files on both sides, then the
// source files of the index scope of each side. Repeated requests for the same merge share one fetch.
import { type BlobFetchReport, type FetchLimits, type SkippedBlob, type WantedBlob, fetchBlobs, fetchLimits, inspectLandedChanges } from '../git/index.ts';
import { defaultFileBudget, isIndexInput, isReferenceTarget, isSourcePath, listRevisionFiles, selectScope, workspaceScope } from '../indexing/index.ts';

export interface MergeRevisions {
  before: string;
  landed: string;
}

const prepared = new Map<string, Promise<BlobFetchReport>>();
/** How long a result that could not fetch every file is reused before the fetch is tried again. */
const retryAfterMs = 5 * 60_000;

/** Files a merge reads, most important first. */
export async function mergeFiles(repositoryPath: string, merge: MergeRevisions, fileBudget = defaultFileBudget): Promise<WantedBlob[]> {
  const { files } = await inspectLandedChanges(repositoryPath, merge.before, merge.landed);
  const changedPaths = files.map((file) => file.path);
  const wanted: WantedBlob[] = [
    ...files.filter((file) => file.status !== 'D').map((file) => ({ commit: merge.landed, path: file.path })),
    ...files.filter((file) => file.status !== 'A').map((file) => ({ commit: merge.before, path: file.path })),
  ];
  if (files.some((file) => isSourcePath(file.path) || isReferenceTarget(file.path))) {
    for (const commit of [merge.landed, merge.before]) {
      const scope = selectScope(await listRevisionFiles(repositoryPath, commit), changedPaths, fileBudget, (await workspaceScope(repositoryPath, commit))?.packages);
      wanted.push(...scope.files.filter(isIndexInput).map((path) => ({ commit, path })));
    }
  }
  return wanted;
}

/**
 * Makes the files a merge needs readable locally within the fetch limits. A failed attempt is not remembered, and a
 * result with files the remote could not provide is tried again after a few minutes.
 */
export function prepareMergeBlobs(repositoryPath: string, merge: MergeRevisions, limits: FetchLimits = fetchLimits()): Promise<BlobFetchReport> {
  const key = JSON.stringify([repositoryPath, merge.before, merge.landed, limits]);
  const known = prepared.get(key);
  if (known) return known;
  const running = mergeFiles(repositoryPath, merge).then((wanted) => fetchBlobs(repositoryPath, wanted, limits));
  const forget = () => {
    if (prepared.get(key) === running) prepared.delete(key);
  };
  running.then(
    (report) => {
      if (report.skipped.some((item) => item.reason === 'unavailable')) setTimeout(forget, retryAfterMs).unref();
    },
    forget,
  );
  prepared.set(key, running);
  return running;
}

/** Forgets earlier preparations, so the next request checks the local data again. */
export function clearPreparedMerges() {
  prepared.clear();
}

/** The skip record for one file at one commit, if it was not made available. */
export const skippedFile = (report: BlobFetchReport | undefined, commit: string, path: string): SkippedBlob | undefined =>
  report?.skipped.find((item) => item.commit === commit && item.path === path);

const mebibytes = (bytes: number) => `${Math.round((bytes / (1024 * 1024)) * 10) / 10} MiB`;

/** A sentence describing why skipped files were not fetched. */
export function skipDetail(report: BlobFetchReport, reason: SkippedBlob['reason']): string {
  return reason === 'limit'
    ? `The file contents were not fetched because this merge reached its fetch limit of ${mebibytes(report.limits.maxBytes)} or ${report.limits.maxFiles} files.`
    : 'The file contents could not be fetched from the remote repository.';
}
