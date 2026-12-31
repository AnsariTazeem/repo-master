import {
  exactOid, requireStructural, structuralBatchLimits,
  type MetadataHeader, type MetadataRequest, type MetadataTerminal, type StructuralMetadataReader,
} from './contracts.ts';

export type MetadataFrameRole = 'info' | 'body';
export type RawMetadataFrameTerminal = Readonly<{
  role: MetadataFrameRole; oid: string; frameBytes: number; exactEnd: true; drained: true;
}>;
/** An admitted transport owns these exact bounded response spans. A persistent
 * process's full-session final EOF/diagnostics/wait must be proven separately
 * before publication; this is one reply's frame boundary, never session exit. */
export interface RawMetadataFrame {
  readonly chunks: AsyncIterable<Uint8Array>;
  finish(): Promise<RawMetadataFrameTerminal>;
  /** Idempotent transport-owned cleanup, including partial acquisition. Must
   * interrupt/settle a competing awaited next/finish and release the reply. */
  abortAndDrain(): Promise<void>;
}
/** Factory rejection must close any resources it acquired. No shell, repository
 * path, blob request, or arbitrary command is expressible through this seam. */
export interface RawMetadataExchange {
  open(role: MetadataFrameRole, request: MetadataRequest, signal?: AbortSignal): Promise<RawMetadataFrame>;
}

class FrameLease {
  private readonly raw: RawMetadataFrame;
  private finished = false;
  private settling = false;
  private drain: Promise<void> | undefined;
  constructor(raw: RawMetadataFrame) { this.raw = raw; }
  cursor(signal?: AbortSignal): FrameCursor {
    requireStructural(this.raw && typeof this.raw.finish === 'function' && typeof this.raw.abortAndDrain === 'function' &&
      this.raw.chunks && typeof this.raw.chunks[Symbol.asyncIterator] === 'function', 'missing owned metadata frame terminal/drain/chunks');
    return new FrameCursor(this.raw.chunks[Symbol.asyncIterator](), signal);
  }
  async finish(role: MetadataFrameRole, oid: string, bytes: number): Promise<void> {
    requireStructural(!this.finished && !this.settling && !this.drain, 'metadata frame already settled');
    this.settling = true; const terminal = await this.raw.finish();
    requireStructural(terminal?.role === role && terminal.oid === oid && terminal.frameBytes === bytes &&
      terminal.exactEnd === true && terminal.drained === true && !this.drain, 'metadata frame terminal mismatch');
    this.finished = true;
  }
  async abort(): Promise<void> {
    if (this.finished) return;
    // Cache the owned cleanup, even when it rejects. A second consumer abort
    // must never launch a duplicate drain of the same frame.
    this.drain ??= Promise.resolve().then(() => {
      requireStructural(this.raw && typeof this.raw.abortAndDrain === 'function', 'missing owned metadata frame drain');
      return this.raw.abortAndDrain();
    });
    await this.drain;
  }
}

/** Cursor holds at most one bounded transport chunk plus one tiny header. */
class FrameCursor {
  private readonly iterator: AsyncIterator<Uint8Array>;
  private readonly signal: AbortSignal | undefined;
  private buffer = Buffer.alloc(0);
  private offset = 0;
  private end = false;
  private consumed = 0;
  constructor(iterator: AsyncIterator<Uint8Array>, signal?: AbortSignal) { this.iterator = iterator; this.signal = signal; }
  private async available(): Promise<boolean> {
    this.signal?.throwIfAborted();
    if (this.offset < this.buffer.length) return true;
    if (this.end) return false;
    const next = await this.iterator.next(); this.signal?.throwIfAborted();
    if (next.done) { this.end = true; this.buffer = Buffer.alloc(0); this.offset = 0; return false; }
    requireStructural(next.value instanceof Uint8Array && next.value.byteLength > 0 &&
      next.value.byteLength <= structuralBatchLimits.chunkBytes, 'metadata raw frame chunk bound');
    this.buffer = Buffer.from(next.value); this.offset = 0;
    return true;
  }
  async piece(max: number): Promise<Buffer> {
    requireStructural(Number.isSafeInteger(max) && max > 0 && max <= structuralBatchLimits.chunkBytes && await this.available(),
      'truncated metadata raw frame');
    const count = Math.min(max, this.buffer.length - this.offset);
    const b = this.buffer.subarray(this.offset, this.offset + count);
    this.offset += count; this.consumed += count;
    requireStructural(Number.isSafeInteger(this.consumed), 'metadata raw frame size overflow');
    return b;
  }
  async line(max: number): Promise<Buffer> {
    const parts: number[] = [];
    while (parts.length < max) {
      const byte = (await this.piece(1))[0]!; parts.push(byte);
      if (byte === 10) return Buffer.from(parts);
    }
    requireStructural(false, 'metadata raw header exceeds bound');
  }
  async exactEnd(): Promise<number> {
    requireStructural(!await this.available(), 'extra metadata raw frame bytes');
    return this.consumed;
  }
}
function decodeHeader(raw: Buffer, request: MetadataRequest, width: 40 | 64): MetadataHeader {
  const match = /^([a-f0-9]+) (commit|tree) (0|[1-9][0-9]*)\n$/.exec(raw.toString('latin1'));
  requireStructural(match && exactOid(match[1], width) && match[1] === request.oid && match[2] === request.type,
    'metadata raw header identity/type mismatch');
  const bytes = Number(match[3]);
  requireStructural(Number.isSafeInteger(bytes) && String(bytes) === match[3] && bytes >= 0 &&
    bytes <= Number.MAX_SAFE_INTEGER - raw.length - 1, 'metadata raw header size mismatch');
  return Object.freeze({ oid: request.oid, type: request.type, bytes });
}
function sameHeader(a: MetadataHeader, b: MetadataHeader): boolean {
  return a.oid === b.oid && a.type === b.type && a.bytes === b.bytes;
}
type ReaderState = 'idle' | 'info' | 'pending' | 'body' | 'poisoned';

/** Converts exact framed byte replies into the typed metadata reader. Single
 * outstanding pair, no body without matching info, no source-blob request.
 * The structural consumer still independently recomputes each Git object hash.
 * If upstream abandons a successful info before body, discard the pending
 * reader and dispose its enclosing session; no info reply remains owned.
 * Never binds a live repository grant or launches/controls Git here. */
export class FramedMetadataReader implements StructuralMetadataReader {
  private readonly width: 40 | 64;
  private readonly exchange: RawMetadataExchange;
  private state: ReaderState = 'idle';
  private pending: MetadataHeader | undefined;
  constructor(width: 40 | 64, exchange: RawMetadataExchange) {
    requireStructural((width === 40 || width === 64) && exchange && typeof exchange.open === 'function', 'invalid metadata frame exchange');
    this.width = width; this.exchange = exchange;
  }
  private get headerLimit(): number { return this.width + 1 + 6 + 1 + String(Number.MAX_SAFE_INTEGER).length + 1; }
  async header(request: MetadataRequest, signal?: AbortSignal): Promise<MetadataHeader> {
    requireStructural(this.state === 'idle', 'metadata frame reader busy or poisoned');
    // Reserve before touching dynamic input (including descriptor traps).
    // Only own data descriptors are read once; the exact frozen captured pair
    // is both validated and dispatched. Pre-dispatch refusal owns no frame.
    this.state = 'info'; let lease: FrameLease | undefined, started = false;
    try {
      requireStructural(request && typeof request === 'object', 'metadata request identity/type denied');
      const oidField = Object.getOwnPropertyDescriptor(request, 'oid'), typeField = Object.getOwnPropertyDescriptor(request, 'type');
      requireStructural(oidField && typeField && Object.hasOwn(oidField, 'value') && Object.hasOwn(typeField, 'value'), 'metadata request requires own data fields');
      const oid: unknown = oidField.value, type: unknown = typeField.value;
      requireStructural(exactOid(oid, this.width) && (type === 'commit' || type === 'tree'), 'metadata request identity/type denied');
      const exact: MetadataRequest = Object.freeze({ oid, type });
      signal?.throwIfAborted(); started = true;
      const raw = await this.exchange.open('info', exact, signal);
      lease = new FrameLease(raw); signal?.throwIfAborted();
      const cursor = lease.cursor(signal), header = decodeHeader(await cursor.line(this.headerLimit), exact, this.width);
      await lease.finish('info', exact.oid, await cursor.exactEnd()); signal?.throwIfAborted();
      this.pending = header; this.state = 'pending'; return header;
    } catch (error) {
      this.state = started ? 'poisoned' : 'idle'; this.pending = undefined; await lease?.abort(); throw error;
    }
  }
  async body(header: MetadataHeader, signal?: AbortSignal): Promise<Awaited<ReturnType<StructuralMetadataReader['body']>>> {
    requireStructural(this.state === 'pending' && this.pending, 'metadata frame body without pending info');
    const expected = this.pending; this.state = 'body';
    let lease: FrameLease | undefined;
    try {
      requireStructural(header && sameHeader(header, expected), 'metadata body does not match pending info');
      signal?.throwIfAborted();
      const raw = await this.exchange.open('body', Object.freeze({ oid: expected.oid, type: expected.type }), signal);
      lease = new FrameLease(raw); signal?.throwIfAborted();
      const owned = lease, cursor = owned.cursor(signal);
      const bodyHeader = decodeHeader(await cursor.line(this.headerLimit), expected, this.width);
      requireStructural(sameHeader(bodyHeader, expected), 'metadata body header differs from info');
      let started = false, complete = false, finished = false, finishing = false, exactBytes: number | undefined;
      const active = () => requireStructural(this.state === 'body' && this.pending === expected, 'metadata frame body inactive');
      const abort = async () => {
        if (finished) return;
        this.state = 'poisoned'; this.pending = undefined; await owned.abort();
      };
      const chunks = { [Symbol.asyncIterator]: async function* () {
        requireStructural(!started, 'metadata body iterator already acquired'); active(); started = true;
        try {
          let remaining = expected.bytes;
          while (remaining > 0) {
            const part = await cursor.piece(Math.min(remaining, structuralBatchLimits.chunkBytes));
            active(); remaining -= part.length; yield part;
          }
          requireStructural((await cursor.piece(1))[0] === 10, 'metadata body trailer mismatch');
          exactBytes = await cursor.exactEnd(); active(); complete = true;
        } finally { if (!complete) await abort(); }
      } };
      const finish = async (): Promise<MetadataTerminal> => {
        requireStructural(!finished && !finishing, 'metadata body already finishing/finished'); finishing = true;
        try {
          requireStructural(complete && exactBytes !== undefined && this.state === 'body', 'metadata body not fully consumed');
          signal?.throwIfAborted(); await owned.finish('body', expected.oid, exactBytes); signal?.throwIfAborted(); active();
          finished = true; this.pending = undefined; this.state = 'idle';
          return Object.freeze({ ...expected, exactFrame: true, drained: true });
        } catch (error) { await abort(); throw error; }
      };
      return Object.freeze({ chunks, finish, abortAndDrain: abort });
    } catch (error) {
      this.state = 'poisoned'; this.pending = undefined; await lease?.abort(); throw error;
    }
  }
}
