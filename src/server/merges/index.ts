// Public entry of the merges module.
export { readFilePatch } from './file-patch.ts';
export type { PatchHunk } from './file-patch.ts';
export { indexStatusBody, indexingState } from './index-status.ts';
export type { IndexStatusBody, IndexingState } from './index-status.ts';
export { localGitPath, localRepositoryPath, readMergeInventory } from './inventory.ts';
export type { MergeInventory } from './inventory.ts';
export { prepareMergeBlobs, skipDetail } from './merge-blobs.ts';
export { PageError, isPaged, pageMerges } from './page.ts';
export type { PageQuery } from './page.ts';
export { defaultUnavailableReason, isUsable, resolveMerge, resolveMergeSelection, unavailableMerge } from './resolve.ts';
