// Public entry of the git module.
export { fetchBlobs, fetchLimits, missingBlobIds, treeBlobs } from './blob-fetch.ts';
export type { BlobFetchReport, FetchLimits, SkippedBlob, WantedBlob } from './blob-fetch.ts';
export { directoryBytes } from './disk-usage.ts';
export { branchHeadRef, fetchBranchHead, fetchCommits, fetchMissingCommits, firstParentChain, prepareRepository, presentCommits } from './fetch.ts';
export { countLandedLines, countLandedLinesByPath, inspectLandedChanges } from './landed-changes.ts';
export type { ChangedPath } from './landed-changes.ts';
export { GitPackLimitError, commitPattern, readOnlyPolicy, requireCommit, runGit, runGitSync } from './run-git.ts';
export { isTreePath, maxSourceLines, parseRange, readSourceRange } from './source-range.ts';
export { streamTreePaths } from './stream-paths.ts';
export type { PathStream, PathStreamOptions } from './stream-paths.ts';
export { readTreeLevel } from './tree.ts';
export { spawnScopedGitRead } from './scoped-read-process.ts';
export { isRegisteredLocalCheckout } from './public-fetch-policy.ts';
export { assertResidentGitEvaluation, withResidentGitEvaluation } from './resident-evaluation.ts';
export { decodeRevisionBlobBatch, maxBlobBytes, readGitBlobBatch, requireBlobIds } from './blob-read.ts';
export type { RevisionBlob } from './blob-read.ts';
