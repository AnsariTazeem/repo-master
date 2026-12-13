// Public entry of the indexing module.
export { blobParseMigration, createGraphStore, graphMigration } from './graph-store.ts';
export type { GraphStore, PublishInput, SnapshotKey, SnapshotRecord } from './graph-store.ts';
export { buildRevisionSnapshot, changeKey, indexBudgets, indexRevision, memoryBudgetBytes, searchDepth } from './index-revision.ts';
export type { IndexBudgets, IndexStats } from './index-revision.ts';
export { adapterConfigured } from './languages/index.ts';
export { fileNodeId } from './parse-file.ts';
export { isSourcePath, listRevisionFiles, readRevisionBlobs } from './revision-files.ts';
export type { EdgeKind, GraphEdge, GraphNode, SourceSpan } from './types.ts';
export { indexerVersion } from './types.ts';
export { workspaceScope } from './workspace-scope.ts';
export type { WorkspaceScope } from './workspace-scope.ts';
export { classifyPath, fileKind, fileKindNames, fileKinds, groupIds, groupLabels, isCodeKind, isIndexInput, isReferenceSource, isReferenceTarget } from './file-kinds.ts';
export type { FileKind, GroupId } from './file-kinds.ts';
export { markupReferences, stylesheetReferences } from './references.ts';
export type { FileReference } from './references.ts';
export { clearPreparedSources } from './dependent-search.ts';
