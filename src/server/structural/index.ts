// Explicit candidate-only interface; no default instances or runtime wiring.
export { StructuralShadow } from './shadow-store.ts';
export { StructuralShadowError, structuralBatchLimits, scopeKey } from './contracts.ts';
export type { StructuralScope, StructuralRole, StructuralAuthority, StructuralMetadataReader, StructuralMetadataReadPermit, MetadataRequest, MetadataHeader, MetadataTerminal, RawStructuralRow, FolderSummary, StructuralStageProgress, SealedStructuralCandidate } from './contracts.ts';
export { FramedMetadataReader } from './framed-reader.ts';
export type { RawMetadataExchange, RawMetadataFrame, RawMetadataFrameTerminal, MetadataFrameRole } from './framed-reader.ts';
