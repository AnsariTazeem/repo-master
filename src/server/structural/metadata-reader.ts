import { createHash } from 'node:crypto';
import {
  exactOid, modeType, nativeKey, requireStructural, structuralBatchLimits, validateComponent,
  type MetadataHeader, type MetadataRequest, type StructuralMetadataReader, type StructuralMode, type StructuralObjectType,
} from './contracts.ts';

export type TreeMember = Readonly<{ name: Buffer; mode: StructuralMode; type: StructuralObjectType; oid: string }>;
type Check = () => void;

/** A streaming raw tree parser. No whole-tree allocation or total-entry cap.
 * Native ordering is verified independently of the later component byte order.
 * Duplicate raw names with distinct modes also fail in the disk unique index. */
export class RawTreeFrames {
  private mode: number[] = [];
  private name: number[] = [];
  private spelling: StructuralMode | undefined;
  private id: Buffer;
  private off = 0;
  private phase: 'mode' | 'name' | 'id' = 'mode';
  private prior: Buffer | undefined;
  private readonly width: 40 | 64;
  constructor(width: 40 | 64) { this.width = width; this.id = Buffer.alloc(width / 2); }
  accept(chunk: Buffer, emit: (row: TreeMember) => void): void {
    for (const byte of chunk) {
      if (this.phase === 'mode') {
        if (byte !== 32) { requireStructural(this.mode.length < 6, 'native mode frame'); this.mode.push(byte); continue; }
        const raw = Buffer.from(this.mode).toString('latin1');
        requireStructural(raw === '40000' || raw === '100644' || raw === '100755' || raw === '120000' || raw === '160000', 'unsupported raw mode');
        this.spelling = raw === '40000' ? '040000' : raw;
        this.mode = []; this.phase = 'name';
      } else if (this.phase === 'name') {
        if (byte !== 0) {
          requireStructural(this.name.length < structuralBatchLimits.componentBytes, 'raw component exceeds lossless profile');
          this.name.push(byte); continue;
        }
        validateComponent(Buffer.from(this.name)); this.phase = 'id'; this.off = 0;
      } else {
        this.id[this.off++] = byte;
        if (this.off !== this.id.length) continue;
        const name = Buffer.from(this.name), mode = this.spelling!;
        const type = modeType(mode), oid = this.id.toString('hex'), key = nativeKey(name, type);
        requireStructural(exactOid(oid, this.width) && (!this.prior || Buffer.compare(this.prior, key) < 0), 'native tree order/zero object/duplicate');
        this.prior = key; this.name = []; this.spelling = undefined; this.phase = 'mode';
        emit(Object.freeze({ name, mode, type, oid }));
      }
    }
  }
  finish(): void { requireStructural(this.phase === 'mode' && this.mode.length === 0, 'truncated raw tree frame'); }
}
export function treeMemberBytes(row: TreeMember): number {
  return row.name.length * 2 + row.oid.length + 64;
}
export function rawTreeEntry(row: TreeMember): Buffer {
  return Buffer.concat([Buffer.from((row.mode === '040000' ? '40000' : row.mode) + ' '), row.name, Buffer.from([0]), Buffer.from(row.oid, 'hex')]);
}

/** Exact incremental Git content hash over one typed object, not a native
 * transport implementation. The transport must explicitly confirm body framing
 * and drain; cleanup is mandatory after partial read or a failing callback. */
export async function streamMetadata(
  reader: StructuralMetadataReader, request: MetadataRequest, width: 40 | 64, check: Check,
  consume: (header: MetadataHeader, chunk: Buffer) => void,
  signal?: AbortSignal,
  begin?: (header: MetadataHeader) => void,
): Promise<MetadataHeader> {
  function current(): void { signal?.throwIfAborted(); check(); }
  current(); requireStructural(exactOid(request.oid, width) && (request.type === 'commit' || request.type === 'tree'), 'non-metadata request');
  const response = await reader.header(Object.freeze({ ...request }), signal);
  current();
  const header = Object.freeze({ oid: response?.oid, type: response?.type, bytes: response?.bytes });
  requireStructural(header.oid === request.oid && header.type === request.type && Number.isSafeInteger(header.bytes) && header.bytes >= 0, 'metadata header mismatch');
  begin?.(header); current();
  // Header/body factory rejection must already close its transport-owned
  // resources. Once a handle is returned, even malformed, drain if available.
  const body = await reader.body(header, signal);
  let complete = false;
  try {
    requireStructural(body && typeof body.abortAndDrain === 'function' && typeof body.finish === 'function', 'missing owned body terminal/drain');
    current();
    const digest = createHash(width === 40 ? 'sha1' : 'sha256').update(header.type + ' ' + header.bytes + '\0');
    let received = 0;
    for await (const bytes of body.chunks) {
      current();
      requireStructural(bytes instanceof Uint8Array && bytes.byteLength > 0 && bytes.byteLength <= structuralBatchLimits.chunkBytes, 'metadata chunk exceeds transport profile');
      const chunk = Buffer.from(bytes);
      requireStructural(received <= header.bytes - chunk.length, 'metadata body longer than declared');
      received += chunk.length; digest.update(chunk); consume(header, chunk); current();
    }
    requireStructural(received === header.bytes && digest.digest('hex') === header.oid, 'metadata body incomplete or wrong object hash');
    const terminal = await body.finish(); current();
    requireStructural(terminal?.oid === header.oid && terminal.type === header.type && terminal.bytes === header.bytes && terminal.exactFrame === true && terminal.drained === true, 'metadata terminal/framing/drain mismatch');
    complete = true; return header;
  } finally {
    if (!complete && body && typeof body.abortAndDrain === 'function') await body.abortAndDrain();
  }
}

export async function verifyStructuralCommit(reader: StructuralMetadataReader, revision: string, tree: string, width: 40 | 64, check: Check, signal?: AbortSignal): Promise<void> {
  const prefix = Buffer.from('tree ' + tree + '\n'); let received = 0;
  await streamMetadata(reader, { oid: revision, type: 'commit' }, width, check, (_header, chunk) => {
    const n = Math.min(prefix.length - received, chunk.length);
    requireStructural(chunk.subarray(0, n).equals(prefix.subarray(received, received + n)), 'commit root identity mismatch');
    received += n;
  }, signal);
  requireStructural(received === prefix.length, 'missing commit root header');
}
