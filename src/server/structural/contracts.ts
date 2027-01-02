import { createHash } from 'node:crypto';

/** A staging identity, never a user grant or an authoritative branch pointer. */
export type StructuralRole = Readonly<{ kind: 'head' } | { kind: 'before' | 'landed'; pull: number }>;
export type StructuralScope = Readonly<{
  repository: string; upstream: string; artifact: string; workspace: string; branch: string;
  epoch: string; generation: string; role: StructuralRole; revision: string; tree: string;
  /** Active authorities bind the exact workspace fence; omitted only for historical sealed fixtures. */
  fence?: string;
}>;
export type MetadataType = 'commit' | 'tree';
export type MetadataRequest = Readonly<{ oid: string; type: MetadataType }>;
export type MetadataHeader = Readonly<MetadataRequest & { bytes: number }>;
/** Ephemeral internal authorization for exactly the metadata request selected
 * by the owning StructuralShadow. It is not a durable receipt, Git residency
 * proof, or a user/repository grant. assertCurrent must run before native
 * dispatch and after every asynchronous boundary. */
export type StructuralMetadataReadPermit = Readonly<{
  scopeKey: string; request: MetadataRequest; assertCurrent: () => void;
}>;
export type MetadataTerminal = Readonly<MetadataHeader & { exactFrame: true; drained: true }>;
/** The admitted transport owns native framing, bounded reads, cancellation and final drain.
 * This layer cannot itself authorize a repository, start Git, fetch or prove that an injected
 * transport is a production-safe native implementation. A rejected header or body
 * factory must clean up resources it acquired before rejection. */
export interface StructuralMetadataReader {
  header(request: MetadataRequest, signal?: AbortSignal): Promise<MetadataHeader>;
  body(header: MetadataHeader, signal?: AbortSignal): Promise<Readonly<{
    chunks: AsyncIterable<Uint8Array>;
    finish: () => Promise<MetadataTerminal>;
    abortAndDrain: () => Promise<void>;
  }>>;
}
export type StructuralMode = '040000' | '100644' | '100755' | '120000' | '160000';
export type StructuralObjectType = 'tree' | 'blob' | 'commit';
export type RawStructuralRow = Readonly<{
  ordinal: number; pathHex: string; mode: StructuralMode; type: StructuralObjectType; oid: string;
  eligibility: 'unknown' | 'none'; packageRoot: false;
}>;
export type FolderSummary = Readonly<{ pathHex: string; direct: number; leaves: number }>;
export type StructuralStageProgress = Readonly<{
  artifactId: string; scopeKey: string; markerSHA256: string; phase: 'need-commit' | 'walking' | 'complete';
  nextOrdinal: number; leaves: number; directories: number; waves: number; chain: string;
  checkpointSHA256: string;
}>;
export type SealedStructuralCandidate = Readonly<{
  artifactId: string; scopeKey: string; rows: number; leaves: number; directories: number;
  rootDirect: number; orderedSHA256: string; chain: string;
}>;
/** Called only inside the candidate staging operation; NOT a cross-database
 * atomic authority guarantee. A live integration must bind its role/worker/
 * membership fence in the authoritative Store transaction before publishing. */
export type StructuralAuthority = (scope: StructuralScope, attempt: string) => boolean;

export const structuralBatchLimits = Object.freeze({
  rows: 256, bytes: 2 * 1024 * 1024, actions: 512, chunkBytes: 64 * 1024,
  componentBytes: 32768, pathBytes: 32768, depth: 256, pageRows: 128, pageBytes: 256 * 1024,
});
/** Only per-frame/per-record/profile bounds. Never silently truncate a tree
 * because of repository file count or total metadata bytes. A record outside
 * the lossless profile is an explicit failure, not a partial result. */
export class StructuralShadowError extends Error {
  constructor(message: string) { super(message); this.name = 'StructuralShadowError'; }
}
export function requireStructural(ok: unknown, reason: string): asserts ok {
  if (!ok) throw new StructuralShadowError(reason);
}
export const structuralHash = (bytes: string | Uint8Array): string => createHash('sha256').update(bytes).digest('hex');
export const structuralLine = (row: RawStructuralRow): string => JSON.stringify(row) + '\n';
export function exactOid(value: unknown, width: number): value is string {
  return typeof value === 'string' && value.length === width && /^[a-f0-9]+$/.test(value) && !/^0+$/.test(value);
}
export function counter(value: unknown): number {
  requireStructural(typeof value === 'number' && Number.isSafeInteger(value) && value >= 0, 'invalid structural counter');
  return value;
}
export function addCounter(a: number, b = 1): number { return counter(a + b); }
function text(value: unknown, description: string, max = 1024): string {
  requireStructural(typeof value === 'string' && value.length > 0 && !value.includes('\0') && Buffer.byteLength(value) <= max, description);
  return value;
}
export function captureScope(value: StructuralScope): StructuralScope {
  const repository = text(value.repository, 'missing repository'), upstream = text(value.upstream, 'missing upstream identity');
  const artifact = text(value.artifact, 'missing artifact'), workspace = text(value.workspace, 'missing workspace');
  const branch = text(value.branch, 'missing literal branch'), generation = text(value.generation, 'missing generation');
  const epoch = text(value.epoch, 'invalid epoch', 30);
  requireStructural(/^(0|[1-9][0-9]*)$/.test(epoch), 'invalid exact epoch');
  const width = value.revision?.length;
  requireStructural((width === 40 || width === 64) && exactOid(value.revision, width) && exactOid(value.tree, width), 'invalid exact revision/tree');
  const roleInput = value.role;
  requireStructural(roleInput && typeof roleInput === 'object', 'missing revision role');
  let role: StructuralRole;
  if (roleInput.kind === 'head') role = Object.freeze({ kind: 'head' });
  else {
    requireStructural(roleInput.kind === 'before' || roleInput.kind === 'landed', 'invalid revision role');
    const pull = counter(roleInput.pull); requireStructural(pull > 0, 'invalid pull');
    role = Object.freeze({ kind: roleInput.kind, pull });
  }
  const fence = value.fence;
  requireStructural(fence === undefined || (typeof fence === 'string' && /^[1-9][0-9]{0,15}$/.test(fence) &&
    Number.isSafeInteger(Number(fence))), 'invalid exact workspace fence');
  // Preserve the canonical shape and digest of historical scopes without a fence.
  return Object.freeze({ repository, upstream, artifact, workspace, branch, epoch, generation, role, revision: value.revision, tree: value.tree,
    ...(fence === undefined ? {} : { fence }) });
}
export function scopeKey(value: StructuralScope): string {
  return structuralHash(JSON.stringify(['raw-structural-shadow-v1', captureScope(value)]));
}
export function attemptToken(value: unknown): string {
  requireStructural(typeof value === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(value), 'invalid attempt identity');
  return value;
}
export function modeType(mode: string): StructuralObjectType {
  if (mode === '040000') return 'tree';
  if (mode === '160000') return 'commit';
  requireStructural(mode === '100644' || mode === '100755' || mode === '120000', 'unsupported native tree mode');
  return 'blob';
}
export function validateComponent(name: Buffer): void {
  requireStructural(name.length > 0 && name.length <= structuralBatchLimits.componentBytes &&
    !name.includes(0) && !name.includes(47) && !name.equals(Buffer.from('.')) && !name.equals(Buffer.from('..')), 'invalid or out-of-profile raw component');
}
export function hexBytes(value: string, empty = false): Buffer {
  requireStructural(typeof value === 'string' && (empty || value.length > 0) && value.length % 2 === 0 && /^[a-f0-9]*$/.test(value), 'invalid raw byte identity');
  return Buffer.from(value, 'hex');
}
export function nativeKey(name: Buffer, type: StructuralObjectType): Buffer {
  return Buffer.concat([name, Buffer.from([type === 'tree' ? 47 : 0])]);
}
