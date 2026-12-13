// Public entry of the indexing module.
export { createGraphStore, graphMigration } from './graph-store.ts';
export type { GraphStore, PublishInput, SnapshotKey, SnapshotRecord } from './graph-store.ts';
export { buildRevisionSnapshot, indexRevision } from './index-revision.ts';
export { adapterConfigured } from './languages/index.ts';
export { fileNodeId } from './parse-file.ts';
export type { ScopePackages } from './revision-files.ts';
export { defaultFileBudget, isSourcePath, listRevisionFiles, readRevisionBlobs, selectScope } from './revision-files.ts';
export type { EdgeKind, GraphEdge, GraphNode, SourceSpan } from './types.ts';
export { workspaceScope } from './workspace-scope.ts';
export type { WorkspaceScope } from './workspace-scope.ts';
export { classifyPath, fileKind, fileKindNames, fileKinds, groupIds, groupLabels, isCodeKind, isIndexInput, isReferenceSource, isReferenceTarget } from './file-kinds.ts';
export type { FileKind, GroupId } from './file-kinds.ts';
export { markupReferences, stylesheetReferences } from './references.ts';
export type { FileReference } from './references.ts';
