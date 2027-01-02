import { createHash, randomUUID } from 'node:crypto';
import { closeSync, constants, existsSync, fstatSync, lstatSync, openSync, readSync, realpathSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
  addCounter, attemptToken, captureScope, counter, exactOid, hexBytes, modeType, nativeKey, requireStructural,
  scopeKey, structuralBatchLimits as limits, structuralHash, structuralLine, validateComponent,
  type FolderSummary, type RawStructuralRow, type SealedStructuralCandidate, type StructuralAuthority,
  type StructuralMode, type StructuralScope, type StructuralStageProgress,
} from './contracts.ts';
import { RawTreeFrames, rawTreeEntry, streamMetadata, treeMemberBytes, verifyStructuralCommit, type TreeMember } from './metadata-reader.ts';
import type { MetadataHeader, MetadataRequest, StructuralMetadataReader, StructuralMetadataReadPermit } from './contracts.ts';

const databaseName = 'structural-shadow.sqlite', markerName = 'structural-shadow.identity.json', appId = 0x52534d31;
const checkpointBytes = 384 * 1024, sealBytes = 4096;
const schema = `
  CREATE TABLE shadow_meta (id INTEGER PRIMARY KEY CHECK(id=1), artifact TEXT NOT NULL, scope_json TEXT NOT NULL, scope_key TEXT NOT NULL, attempt TEXT NOT NULL, checkpoint TEXT NOT NULL, waves INTEGER NOT NULL, chain TEXT NOT NULL, seal TEXT);
  CREATE TABLE metadata_objects (oid TEXT PRIMARY KEY, bytes INTEGER NOT NULL, sealed INTEGER NOT NULL CHECK(sealed IN(0,1))) WITHOUT ROWID;
  CREATE TABLE tree_members (tree TEXT NOT NULL, name BLOB NOT NULL, native_key BLOB NOT NULL, mode TEXT NOT NULL, type TEXT NOT NULL, oid TEXT NOT NULL, PRIMARY KEY(tree,name), UNIQUE(tree,native_key)) WITHOUT ROWID;
  CREATE TABLE inventory (ordinal INTEGER PRIMARY KEY, path BLOB NOT NULL UNIQUE, parent BLOB NOT NULL, mode TEXT NOT NULL, type TEXT NOT NULL, oid TEXT NOT NULL);
  CREATE INDEX inventory_parent ON inventory(parent);
  CREATE INDEX inventory_tree_oid ON inventory(type,oid);
  CREATE TABLE folders (path BLOB PRIMARY KEY, direct INTEGER NOT NULL, leaves INTEGER NOT NULL) WITHOUT ROWID;
  CREATE TABLE waves (n INTEGER PRIMARY KEY, lo INTEGER NOT NULL, hi INTEGER NOT NULL, actions INTEGER NOT NULL, previous TEXT NOT NULL, rows_hash TEXT NOT NULL, checkpoint TEXT NOT NULL, chain TEXT NOT NULL);
`;
type Frame = { nameHex: string; oid: string; lastHex: string | null; direct: number; leaves: number };
type Checkpoint = { phase: StructuralStageProgress['phase']; next: number; leaves: number; directories: number; frames: Frame[] };
type Meta = { artifact: string; scope_json: string; scope_key: string; attempt: string; checkpoint: string; waves: number; chain: string; seal: string | null };
type Walk = { kind: 'need'; oid: string } | { kind: 'row'; row: RawStructuralRow; parent: Buffer } | { kind: 'folder'; folder: FolderSummary } | { kind: 'done' };
type Marker = Readonly<{ format: 'structural-shadow-v1'; artifactId: string; scopeKey: string; device: string; inode: string }>;
type Options = Readonly<{ directory: string; scope: StructuralScope; attempt: string; currentAuthority: StructuralAuthority }>;
type ResumeOptions = Options & Readonly<{ previousAttempt: string; previous: StructuralStageProgress }>;
const initial = (tree?: string): Checkpoint => ({
  phase: tree ? 'walking' : 'need-commit', next: 0, leaves: 0, directories: 0,
  frames: tree ? [{ nameHex: '', oid: tree, lastHex: null, direct: 0, leaves: 0 }] : [],
});
const checkpointText = (cp: Checkpoint): string => JSON.stringify(cp);
const startChain = (key: string): string => structuralHash(JSON.stringify(['structural-shadow-wave-v1', key]));
function chainValue(key: string, n: number, lo: number, hi: number, actions: number, previous: string, rowsHash: string, checkpoint: string): string {
  return structuralHash(JSON.stringify([key, n, lo, hi, actions, previous, rowsHash, structuralHash(checkpoint)]));
}
function parseCheckpoint(raw: string, scope: StructuralScope): Checkpoint {
  requireStructural(Buffer.byteLength(raw) <= checkpointBytes, 'checkpoint exceeds lossless profile');
  const cp = JSON.parse(raw) as Checkpoint;
  requireStructural(cp.phase === 'need-commit' || cp.phase === 'walking' || cp.phase === 'complete', 'invalid checkpoint phase');
  requireStructural(counter(cp.next) === addCounter(counter(cp.leaves), counter(cp.directories)) && Array.isArray(cp.frames) && cp.frames.length <= limits.depth + 1, 'invalid checkpoint counts');
  if (cp.phase === 'walking') requireStructural(cp.frames.length > 0, 'missing active checkpoint frame');
  else requireStructural(cp.frames.length === 0 && (cp.phase !== 'need-commit' || cp.next === 0), 'unexpected checkpoint frames');
  let pathBytes = 0; const active = new Set<string>();
  for (let i = 0; i < cp.frames.length; i++) {
    const f = cp.frames[i]!, name = hexBytes(f.nameHex, i === 0);
    if (i === 0) requireStructural(f.nameHex === '' && f.oid === scope.tree, 'checkpoint root identity');
    else {
      validateComponent(name); pathBytes += name.length + (i > 1 ? 1 : 0);
      requireStructural(cp.frames[i - 1]!.lastHex === f.nameHex && pathBytes <= limits.pathBytes, 'invalid checkpoint ancestor cursor');
    }
    requireStructural(exactOid(f.oid, scope.tree.length) && !active.has(f.oid), 'checkpoint tree cycle/identity');
    active.add(f.oid); counter(f.direct); counter(f.leaves);
    if (f.lastHex !== null) validateComponent(hexBytes(f.lastHex));
    if (f.lastHex === null) requireStructural(f.direct === 0 && f.leaves === 0, 'invalid empty cursor counts');
  }
  requireStructural(checkpointText(cp) === raw, 'checkpoint canonical bytes');
  return cp;
}
function currentPath(frames: Frame[]): Buffer {
  const parts: Buffer[] = [];
  for (let i = 1; i < frames.length; i++) {
    if (i > 1) parts.push(Buffer.from('/'));
    parts.push(hexBytes(frames[i]!.nameHex));
  }
  return Buffer.concat(parts);
}
function rowObject(raw: Record<string, unknown>, width: number): RawStructuralRow {
  requireStructural(raw.path instanceof Uint8Array && raw.parent instanceof Uint8Array && typeof raw.mode === 'string' && typeof raw.type === 'string' && exactOid(raw.oid, width), 'stored raw row fields');
  const path = Buffer.from(raw.path), parent = Buffer.from(raw.parent), mode = raw.mode as StructuralMode, type = modeType(mode);
  requireStructural(type === raw.type && path.length > 0 && path.length <= limits.pathBytes && path.subarray(0, Math.max(path.lastIndexOf(47), 0)).equals(parent), 'stored raw row identity/parent');
  let start = 0, depth = 0;
  for (let i = 0; i <= path.length; i++) {
    if (i === path.length || path[i] === 47) { validateComponent(path.subarray(start, i)); start = i + 1; depth++; }
  }
  requireStructural(depth <= limits.depth, 'stored raw path depth exceeds profile');
  return { ordinal: counter(raw.ordinal), pathHex: path.toString('hex'), mode, type, oid: raw.oid, eligibility: mode === '100644' || mode === '100755' ? 'unknown' : 'none', packageRoot: false };
}
function entryObject(raw: Record<string, unknown>, width: number): TreeMember {
  requireStructural(raw.name instanceof Uint8Array && raw.native_key instanceof Uint8Array && typeof raw.mode === 'string' && exactOid(raw.oid, width), 'stored native member fields');
  const name = Buffer.from(raw.name), mode = raw.mode as StructuralMode, type = modeType(mode);
  validateComponent(name); requireStructural(raw.type === type && Buffer.from(raw.native_key).equals(nativeKey(name, type)), 'stored native member derived keys');
  return { name, mode, type, oid: raw.oid };
}
function ownedDirectory(value: string): string {
  const p = resolve(value), s = lstatSync(p);
  requireStructural(realpathSync(p) === p && s.isDirectory() && !s.isSymbolicLink() && (s.mode & 0o777) === 0o700 && s.uid === process.getuid?.(), 'explicit private POSIX 0700 staging directory required');
  return p;
}
function fileStamp(path: string) {
  const s = lstatSync(path, { bigint: true });
  requireStructural(realpathSync(path) === path && s.isFile() && s.nlink === 1n && (s.mode & 0o777n) === 0o600n && s.uid === BigInt(process.getuid?.() ?? -1), 'private regular staging file required');
  return { device: s.dev.toString(), inode: s.ino.toString(), bytes: s.size.toString(), mtime: s.mtimeNs.toString(), ctime: s.ctimeNs.toString() };
}
/** SQLite rollback-journal format uses read/write version bytes 1/1.
 * Reject WAL format before a SQLite connection can create -shm/-wal files in
 * this exclusive private directory, even on a read-only probe. */
function requireDeleteHeader(path: string): void {
  const before = fileStamp(path), fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const held = fstatSync(fd, { bigint: true });
    requireStructural(held.dev.toString() === before.device && held.ino.toString() === before.inode && held.size.toString() === before.bytes, 'staging header identity');
    const header = Buffer.alloc(100); let read = 0;
    while (read < header.length) { const n = readSync(fd, header, read, header.length - read, read); if (!n) break; read += n; }
    requireStructural(read === header.length && header.subarray(0, 16).equals(Buffer.from('SQLite format 3\0')) && header[18] === 1 && header[19] === 1, 'unverified staging journal mode/header');
    requireStructural(JSON.stringify(fileStamp(path)) === JSON.stringify(before), 'staging header generation changed');
  } finally { closeSync(fd); }
}
function markerOf(directory: string): Marker {
  const p = join(directory, markerName), s = fileStamp(p);
  requireStructural(BigInt(s.bytes) <= 4096n, 'oversize staging marker');
  const fd = openSync(p, constants.O_RDONLY | constants.O_NOFOLLOW);
  let raw: string;
  try {
    const held = fstatSync(fd, { bigint: true });
    requireStructural(held.dev.toString() === s.device && held.ino.toString() === s.inode && held.size.toString() === s.bytes, 'marker descriptor changed');
    const b = Buffer.alloc(4097); let n = 0;
    while (n < b.length) { const q = readSync(fd, b, n, b.length - n, null); if (!q) break; n += q; }
    requireStructural(n === Number(s.bytes) && JSON.stringify(fileStamp(p)) === JSON.stringify(s), 'marker generation changed');
    raw = b.subarray(0, n).toString('utf8');
  } finally { closeSync(fd); }
  const m = JSON.parse(raw) as Marker;
  requireStructural(m.format === 'structural-shadow-v1' && Object.keys(m).length === 5 && /^[0-9a-f-]{36}$/.test(m.artifactId) && /^[a-f0-9]{64}$/.test(m.scopeKey) && JSON.stringify(m) + '\n' === raw, 'invalid explicit staging identity');
  const got = fileStamp(join(directory, databaseName));
  requireStructural(got.device === m.device && got.inode === m.inode, 'staging file inode changed'); return Object.freeze(m);
}
function sameMarker(a: Marker, b: Marker): boolean {
  return a.format === b.format && a.artifactId === b.artifactId && a.scopeKey === b.scopeKey && a.device === b.device && a.inode === b.inode;
}
function markerSHA(marker: Marker): string {
  return structuralHash(JSON.stringify([marker.format,marker.artifactId,marker.scopeKey,marker.device,marker.inode]));
}
function checkSchema(db: DatabaseSync): void {
  requireStructural(db.prepare('PRAGMA application_id').get()?.application_id === appId && db.prepare('PRAGMA user_version').get()?.user_version === 1, 'unrecognized staging schema');
  requireStructural(db.prepare('PRAGMA journal_mode').get()?.journal_mode === 'delete', 'unverified staging journal mode');
  const tables = db.prepare("SELECT name FROM sqlite_schema WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all().map(x => x.name);
  requireStructural(JSON.stringify(tables) === JSON.stringify(['folders', 'inventory', 'metadata_objects', 'shadow_meta', 'tree_members', 'waves']), 'unexpected staging tables');
  const exactDefinitions = schema.split(';').map(x => x.trim()).filter(Boolean).sort();
  const actual = db.prepare('SELECT sql FROM sqlite_schema WHERE sql IS NOT NULL').all().map(x => x.sql).sort();
  requireStructural(JSON.stringify(actual) === JSON.stringify(exactDefinitions), 'staging DDL/index/trigger identity changed');
}
function readMeta(db: DatabaseSync): Meta {
  const m = db.prepare('SELECT artifact,scope_json,scope_key,attempt,checkpoint,waves,chain,seal FROM shadow_meta WHERE id=1').get();
  requireStructural(m && typeof m.artifact === 'string' && typeof m.scope_json === 'string' && typeof m.scope_key === 'string' && typeof m.attempt === 'string' && typeof m.checkpoint === 'string' && typeof m.waves === 'number' && typeof m.chain === 'string' && (m.seal === null || typeof m.seal === 'string'), 'malformed staging meta');
  return { artifact: m.artifact, scope_json: m.scope_json, scope_key: m.scope_key, attempt: m.attempt, checkpoint: m.checkpoint, waves: counter(m.waves), chain: m.chain, seal: m.seal };
}
function action(db: DatabaseSync, cp: Checkpoint, width: number): Walk {
  if (cp.phase === 'complete') return { kind: 'done' };
  requireStructural(cp.phase === 'walking', 'commit not verified');
  const frame = cp.frames.at(-1)!;
  const object = db.prepare('SELECT sealed FROM metadata_objects WHERE oid=?').get(frame.oid);
  if (!object || object.sealed !== 1) return { kind: 'need', oid: frame.oid };
  const prefix = currentPath(cp.frames);
  const found = frame.lastHex === null
    ? db.prepare('SELECT name,native_key,mode,type,oid FROM tree_members WHERE tree=? ORDER BY name LIMIT 1').get(frame.oid)
    : db.prepare('SELECT name,native_key,mode,type,oid FROM tree_members WHERE tree=? AND name>? ORDER BY name LIMIT 1').get(frame.oid, hexBytes(frame.lastHex));
  if (!found) {
    const folder = { pathHex: prefix.toString('hex'), direct: frame.direct, leaves: frame.leaves };
    cp.frames.pop();
    if (cp.frames.length) {
      const parent = cp.frames.at(-1)!; parent.leaves = addCounter(parent.leaves, frame.leaves);
    } else {
      requireStructural(frame.leaves === cp.leaves && cp.next === addCounter(cp.leaves, cp.directories), 'root count conservation'); cp.phase = 'complete';
    }
    return { kind: 'folder', folder };
  }
  const member = entryObject(found, width), path = prefix.length ? Buffer.concat([prefix, Buffer.from('/'), member.name]) : member.name;
  requireStructural(path.length <= limits.pathBytes && cp.frames.length <= limits.depth, 'raw path/depth exceeds lossless profile');
  const row: RawStructuralRow = { ordinal: cp.next, pathHex: path.toString('hex'), mode: member.mode, type: member.type, oid: member.oid,
    eligibility: member.mode === '100644' || member.mode === '100755' ? 'unknown' : 'none', packageRoot: false };
  cp.next = addCounter(cp.next); frame.lastHex = member.name.toString('hex'); frame.direct = addCounter(frame.direct);
  if (member.type === 'tree') {
    requireStructural(!cp.frames.some(x => x.oid === member.oid), 'ancestor tree cycle'); cp.directories = addCounter(cp.directories);
    cp.frames.push({ nameHex: frame.lastHex, oid: member.oid, lastHex: null, direct: 0, leaves: 0 });
  } else { cp.leaves = addCounter(cp.leaves); frame.leaves = addCounter(frame.leaves); }
  return { kind: 'row', row, parent: prefix };
}
function verifyTree(db: DatabaseSync, oid: string, expectedBytes: number, width: number, check: () => void): void {
  const digest = createHash(width === 40 ? 'sha1' : 'sha256').update('tree ' + expectedBytes + '\0');
  let bytes = 0, n = 0;
  for (const raw of db.prepare('SELECT name,native_key,mode,type,oid FROM tree_members WHERE tree=? ORDER BY native_key').iterate(oid)) {
    if (n++ % limits.rows === 0) check();
    const e = rawTreeEntry(entryObject(raw, width)); bytes = addCounter(bytes, e.length); digest.update(e);
  }
  requireStructural(bytes === expectedBytes && digest.digest('hex') === oid, 'sealed metadata tree byte/hash mismatch'); check();
}
function stateShape(m: Meta, marker: Marker, scope: StructuralScope): void {
  requireStructural(m.artifact === marker.artifactId && m.scope_key === marker.scopeKey && m.scope_key === scopeKey(scope) && m.scope_json === JSON.stringify(scope), 'staging scope identity changed');
  requireStructural(/^[a-f0-9]{64}$/.test(m.chain), 'invalid wave receipt chain'); attemptToken(m.attempt);
}
/** Replay each persisted wave from exact authenticated disk tree entries.
 * This validates durable continuation, not an independent native oracle or a live grant. */
function replay(db: DatabaseSync, m: Meta, scope: StructuralScope, check: () => void): Checkpoint {
  const wanted = parseCheckpoint(m.checkpoint, scope), width = scope.tree.length;
  for (const raw of db.prepare('SELECT oid,bytes,sealed FROM metadata_objects ORDER BY oid').iterate()) {
    check(); requireStructural(exactOid(raw.oid, width) && (raw.sealed === 0 || raw.sealed === 1), 'invalid staged object');
    if (raw.sealed === 1) verifyTree(db, raw.oid, counter(raw.bytes), width, check);
  }
  requireStructural(!db.prepare('SELECT 1 FROM tree_members m LEFT JOIN metadata_objects o ON o.oid=m.tree WHERE o.oid IS NULL LIMIT 1').get(), 'orphan member rows');
  requireStructural(!db.prepare("SELECT 1 FROM metadata_objects o WHERE o.oid<>? AND NOT EXISTS (SELECT 1 FROM inventory i WHERE i.type='tree' AND i.oid=o.oid) LIMIT 1").get(scope.tree) &&
    (wanted.phase !== 'need-commit' || !db.prepare('SELECT 1 FROM metadata_objects LIMIT 1').get()), 'unreachable staged object');
  const cp = initial(wanted.phase === 'need-commit' ? undefined : scope.tree);
  let chain = startChain(m.scope_key), wave = 0, folders = 0;
  for (const w of db.prepare('SELECT * FROM waves ORDER BY n').iterate()) {
    check(); requireStructural(w.n === wave && w.lo === cp.next && typeof w.checkpoint === 'string' && typeof w.rows_hash === 'string' && typeof w.chain === 'string' && w.previous === chain, 'wave order/identity');
    const count = counter(w.actions); requireStructural(count > 0 && count <= limits.actions, 'wave action bound');
    const hash = createHash('sha256'); let rows = 0, bytes = 0;
    for (let i = 0; i < count; i++) {
      const a = action(db, cp, width);
      if (a.kind === 'row') {
        const raw = db.prepare('SELECT * FROM inventory WHERE ordinal=?').get(a.row.ordinal);
        requireStructural(raw && structuralLine(rowObject(raw, width)) === structuralLine(a.row) && raw.parent instanceof Uint8Array && Buffer.from(raw.parent).equals(a.parent), 'replayed raw row mismatch');
        const line = structuralLine(a.row); hash.update(line); bytes += Buffer.byteLength(line); rows++;
      } else if (a.kind === 'folder') {
        const f = db.prepare('SELECT direct,leaves FROM folders WHERE path=?').get(hexBytes(a.folder.pathHex, true));
        requireStructural(f?.direct === a.folder.direct && f.leaves === a.folder.leaves, 'replayed folder count mismatch'); folders++;
      } else requireStructural(false, 'wave advances past verified metadata');
    }
    requireStructural(rows <= limits.rows && bytes <= limits.bytes && cp.next === w.hi && checkpointText(cp) === w.checkpoint && hash.digest('hex') === w.rows_hash, 'wave receipt replay mismatch');
    chain = chainValue(m.scope_key, wave, counter(w.lo), counter(w.hi), count, chain, w.rows_hash, w.checkpoint);
    requireStructural(chain === w.chain, 'wave receipt chain mismatch'); wave++;
  }
  requireStructural(wave === m.waves && chain === m.chain && checkpointText(cp) === checkpointText(wanted), 'checkpoint replay mismatch');
  requireStructural(db.prepare('SELECT count(*) AS n FROM inventory').get()?.n === cp.next && db.prepare('SELECT count(*) AS n FROM folders').get()?.n === folders, 'unexpected extra staged rows');
  return cp;
}
function finalReceipt(db: DatabaseSync, m: Meta, cp: Checkpoint, width: number, check: () => void): SealedStructuralCandidate {
  requireStructural(cp.phase === 'complete', 'incomplete candidate'); const hash = createHash('sha256'); let n = 0;
  for (const raw of db.prepare('SELECT * FROM inventory ORDER BY ordinal').iterate()) {
    if (n % limits.rows === 0) check();
    const row = rowObject(raw, width); requireStructural(row.ordinal === n++, 'ordinal gap'); hash.update(structuralLine(row));
  }
  const root = db.prepare('SELECT direct,leaves FROM folders WHERE path=?').get(Buffer.alloc(0));
  requireStructural(n === cp.next && root && root.leaves === cp.leaves && cp.next === addCounter(cp.leaves, cp.directories) &&
    db.prepare('SELECT count(*) AS n FROM folders').get()?.n === cp.directories + 1, 'final structural conservation'); check();
  return Object.freeze({ artifactId: m.artifact, scopeKey: m.scope_key, rows: n, leaves: cp.leaves, directories: cp.directories, rootDirect: counter(root.direct), orderedSHA256: hash.digest('hex'), chain: m.chain });
}

function parseSeal(raw: string, m: Meta, cp: Checkpoint): SealedStructuralCandidate {
  requireStructural(Buffer.byteLength(raw) <= sealBytes && cp.phase === 'complete', 'invalid candidate seal size/phase');
  const value = JSON.parse(raw) as SealedStructuralCandidate;
  requireStructural(typeof value.orderedSHA256 === 'string' && /^[a-f0-9]{64}$/.test(value.orderedSHA256), 'invalid sealed candidate ordered digest');
  const exact = { artifactId: m.artifact, scopeKey: m.scope_key, rows: cp.next, leaves: cp.leaves, directories: cp.directories,
    rootDirect: counter(value.rootDirect), orderedSHA256: value.orderedSHA256, chain: m.chain };
  requireStructural(JSON.stringify(exact) === raw, 'invalid candidate seal identity/shape');
  return Object.freeze(exact);
}
function dataVersion(db: DatabaseSync): number { return counter(db.prepare('PRAGMA data_version').get()?.data_version); }
type ActiveMetadataRequest = {
  request: MetadataRequest; signal?: AbortSignal; permit?: StructuralMetadataReadPermit; denied?: boolean; checking?: boolean; authorityChecking?: boolean;
};

/** Dedicated disposable candidate only, not production Store or a default runtime.
 * Caller must exclusively own its POSIX directory. Application authority callback
 * is an injected fence; it is not a transaction with the live membership store. */
export class StructuralShadow {
  private busy = false; private closed = false; private commitVerified = false;
  // Only one owned reader request at a time. No repository-wide in-memory
  // discovery set or durable, replayable request authorization.
  private activeMetadata?: ActiveMetadataRequest;
  // data_version is meaningful only on the same SQLite connection. Anchor
  // it under secure create/resume validation, then deny native discovery
  // after any peer commit (including restore/ABA), not just changed rows.
  private readonly ownerDataVersion: number;
  private nativePermitUsed = false;
  private nativeCustodyLost = false;
  private sealedVersion: number | undefined; private sealedStamp: string | undefined;
  private readonly db: DatabaseSync;
  private readonly directory: string;
  private readonly marker: Marker;
  private readonly scope: StructuralScope;
  private readonly attempt: string;
  private readonly authority: StructuralAuthority;
  private constructor(db: DatabaseSync, directory: string, marker: Marker, scope: StructuralScope, attempt: string, authority: StructuralAuthority, ownerDataVersion: number) {
    this.db = db; this.directory = directory; this.marker = marker;
    this.scope = scope; this.attempt = attempt; this.authority = authority; this.ownerDataVersion = ownerDataVersion;
  }
  static create(options: Options): StructuralShadow {
    const directory = ownedDirectory(options.directory), scope = captureScope(options.scope), token = attemptToken(options.attempt);
    requireStructural(typeof options.currentAuthority === 'function' && options.currentAuthority(scope, token) === true, 'staging authority denied');
    const path = join(directory, databaseName); requireStructural(!existsSync(join(directory, markerName)), 'staging artifact already present');
    const fd = openSync(path, 'wx', 0o600); closeSync(fd);
    const file = fileStamp(path), marker: Marker = { format: 'structural-shadow-v1', artifactId: randomUUID(), scopeKey: scopeKey(scope), device: file.device, inode: file.inode };
    const db = new DatabaseSync(path, { timeout: 500 });
    let ownerVersion: number | undefined;
    try {
      db.exec('PRAGMA trusted_schema=OFF; PRAGMA journal_mode=DELETE; PRAGMA synchronous=FULL; PRAGMA temp_store=FILE; PRAGMA cache_size=-2048; BEGIN IMMEDIATE;');
      try {
        db.exec(schema); db.exec('PRAGMA application_id=' + appId + '; PRAGMA user_version=1;');
        db.prepare('INSERT INTO shadow_meta VALUES(1,?,?,?,?,?,?,?,NULL)').run(marker.artifactId, JSON.stringify(scope), marker.scopeKey, token, checkpointText(initial()), 0, startChain(marker.scopeKey));
        requireStructural(options.currentAuthority(scope, token) === true, 'staging authority revoked');
        ownerVersion = dataVersion(db); db.exec('COMMIT');
      } catch (e) { db.exec('ROLLBACK'); throw e; }
      requireStructural(fileStamp(path).inode === marker.inode && fileStamp(path).device === marker.device, 'staging file replaced');
      writeFileSync(join(directory, markerName), JSON.stringify(marker) + '\n', { flag: 'wx', mode: 0o600, flush: true });
      requireStructural(sameMarker(markerOf(directory), marker), 'staging marker mismatch');
      requireStructural(ownerVersion !== undefined, 'missing owned SQLite custody anchor');
      return new StructuralShadow(db, directory, marker, scope, token, options.currentAuthority, ownerVersion);
    } catch (e) { db.close(); throw e; }
  }
  static resume(options: ResumeOptions): StructuralShadow {
    const directory = ownedDirectory(options.directory), scope = captureScope(options.scope), token = attemptToken(options.attempt);
    const previous = attemptToken(options.previousAttempt), marker = markerOf(directory), path = join(directory, databaseName);
    requireStructural(token !== previous && marker.scopeKey === scopeKey(scope) && options.previous.artifactId === marker.artifactId &&
      options.previous.scopeKey === marker.scopeKey && options.previous.markerSHA256 === markerSHA(marker) &&
      options.currentAuthority(scope, token) === true, 'resume scope/fence/physical identity denied');
    requireStructural(sameMarker(markerOf(directory), marker), 'resume marker changed by callback');
    requireStructural(!['-journal', '-wal', '-shm'].some(x => existsSync(path + x)), 'unverified staging sidecars');
    const sourceStamp = JSON.stringify(fileStamp(path));
    requireDeleteHeader(path); // no SQLite open for a switched WAL-format artifact
    const current = () => {
      requireStructural(options.currentAuthority(scope, token) === true, 'resume authority revoked');
      requireStructural(sameMarker(markerOf(directory), marker), 'resume marker physical identity changed');
    };
    function exactPrevious(db: DatabaseSync): Meta {
      checkSchema(db); const m = readMeta(db); stateShape(m, marker, scope); const cp = parseCheckpoint(m.checkpoint, scope);
      requireStructural(m.attempt === previous && m.chain === options.previous.chain && m.waves === options.previous.waves &&
        structuralHash(m.checkpoint) === options.previous.checkpointSHA256 && cp.phase === options.previous.phase &&
        cp.next === options.previous.nextOrdinal && cp.leaves === options.previous.leaves && cp.directories === options.previous.directories, 'stale resume receipt or attempt');
      return m;
    }
    const probe = new DatabaseSync(path, { readOnly: true, timeout: 500 }); let expected: Meta;
    try {
      probe.exec('PRAGMA query_only=ON; PRAGMA trusted_schema=OFF; PRAGMA cache_size=-2048;');
      expected = exactPrevious(probe); const cp = replay(probe, expected, scope, current);
      if (expected.seal !== null) {
        parseSeal(expected.seal, expected, cp);
        requireStructural(JSON.stringify(finalReceipt(probe, expected, cp, scope.tree.length, current)) === expected.seal, 'existing seal differs');
      }
    } finally { probe.close(); }
    current();
    requireStructural(sameMarker(markerOf(directory), marker) && JSON.stringify(fileStamp(path)) === sourceStamp, 'resume custody changed');
    const db = new DatabaseSync(path, { timeout: 500 });
    let version: number | undefined, ownerVersion: number | undefined;
    try {
      db.exec('PRAGMA trusted_schema=OFF; PRAGMA synchronous=FULL; PRAGMA temp_store=FILE; PRAGMA cache_size=-2048; BEGIN IMMEDIATE;');
      try {
        requireStructural(JSON.stringify(fileStamp(path)) === sourceStamp, 'resume physical snapshot changed');
        const m = exactPrevious(db); requireStructural(JSON.stringify(m) === JSON.stringify(expected), 'resume snapshot/fence changed'); current();
        // Dedicated private artifact only: replay again inside the same write-lock
        // that claims the exact candidate. Never hold this lock on production Store.
        const cp = replay(db, m, scope, current);
        if (m.seal !== null) {
          parseSeal(m.seal, m, cp);
          requireStructural(JSON.stringify(finalReceipt(db, m, cp, scope.tree.length, current)) === m.seal, 'locked resume seal differs');
          version = dataVersion(db);
        }
        requireStructural(db.prepare('UPDATE shadow_meta SET attempt=? WHERE id=1 AND attempt=?').run(token, previous).changes === 1, 'resume CAS lost');
        current(); ownerVersion = dataVersion(db); db.exec('COMMIT');
      } catch (e) { db.exec('ROLLBACK'); throw e; }
      requireStructural(ownerVersion !== undefined, 'missing owned SQLite custody anchor');
      const shadow = new StructuralShadow(db, directory, marker, scope, token, options.currentAuthority, ownerVersion);
      if (version !== undefined) shadow.bindSealed(version);
      return shadow;
    } catch (e) { db.close(); throw e; }
  }
  private checkNativeCustody(): void {
    if (!this.nativePermitUsed) return; // existing readers do not incur a per-check PRAGMA
    requireStructural(!this.nativeCustodyLost, 'native metadata SQLite custody changed; validated resume required');
    try {
      requireStructural(dataVersion(this.db) === this.ownerDataVersion, 'native metadata SQLite custody changed; validated resume required');
    } catch (error) { this.nativeCustodyLost = true; throw error; }
  }
  private check(): Meta {
    const active = this.scope.fence !== undefined ? this.activeMetadata : undefined;
    if (active?.authorityChecking) { active.denied = true; requireStructural(false, 'metadata permit authority reentry'); }
    if (active) active.authorityChecking = true;
    try {
      requireStructural(!this.closed, 'staging scope/fence invalid');
      this.checkNativeCustody();
      requireStructural(!active?.denied, 'metadata read permit no longer current');
      requireStructural(this.authority(this.scope, this.attempt) === true, 'staging scope/fence invalid');
      this.checkNativeCustody();
      requireStructural(!active?.denied, 'metadata read permit no longer current');
      requireStructural(sameMarker(markerOf(this.directory), this.marker), 'staging marker physical identity changed');
      const m = readMeta(this.db); stateShape(m, this.marker, this.scope);
      requireStructural(m.attempt === this.attempt, 'staging attempt superseded');
      this.checkNativeCustody(); return m;
    } catch (error) {
      if (active) active.denied = true;
      throw error;
    } finally { if (active) active.authorityChecking = false; }
  }
  private tx<T>(write: (m: Meta) => T, signal?: AbortSignal): T {
    this.check(); signal?.throwIfAborted(); this.db.exec('BEGIN IMMEDIATE');
    try {
      const m = this.check(); signal?.throwIfAborted();
      const result = write(m); this.check(); signal?.throwIfAborted();
      this.db.exec('COMMIT'); return result;
    } catch (e) { this.db.exec('ROLLBACK'); throw e; }
  }
  progress(): StructuralStageProgress {
    const m = this.check(), cp = parseCheckpoint(m.checkpoint, this.scope);
    return Object.freeze({ artifactId: m.artifact, scopeKey: m.scope_key, markerSHA256: markerSHA(this.marker), phase: cp.phase, nextOrdinal: cp.next, leaves: cp.leaves,
      directories: cp.directories, waves: m.waves, chain: m.chain, checkpointSHA256: structuralHash(m.checkpoint) });
  }
  /** Native session composition may obtain a witness only from this actual
   * shadow's currently executing private walker, never an arbitrary full OID.
   * A resumed candidate re-verifies the commit and can then request whichever
   * authenticated tree its persisted checkpoint requires (not always root).
   * The factory must hold this exact shadow; raw caller-provided witness
   * shapes do not establish authorization or native process residency. */
  metadataPermit(scope: StructuralScope, attempt: string, request: MetadataRequest): StructuralMetadataReadPermit {
    const active = this.activeMetadata;
    requireStructural(this.busy && !this.closed && active && !active.denied, 'metadata request not selected by this owned traversal');
    requireStructural(this.scope.fence !== undefined, 'native metadata requires an active workspace fence');
    if (active.checking || active.authorityChecking) { active.denied = true; requireStructural(false, 'metadata permit authority reentry'); }
    active.checking = true;
    try {
      requireStructural(scopeKey(scope) === this.marker.scopeKey && attemptToken(attempt) === this.attempt &&
        request.oid === active.request.oid && request.type === active.request.type, 'metadata request not selected by this owned traversal');
      this.nativePermitUsed = true;
      if (!active.permit) {
        let held: Meta;
        try {
          active.signal?.throwIfAborted(); held = this.check();
          requireStructural(!active.denied, 'metadata read permit no longer current');
        } catch (error) { active.denied = true; throw error; }
        const assertCurrent = () => {
          if (active.checking || active.authorityChecking) { active.denied = true; requireStructural(false, 'metadata permit authority reentry'); }
          active.checking = true;
          try {
            requireStructural(this.activeMetadata === active && this.busy && !this.closed && !active.denied,
              'metadata read permit no longer current');
            active.signal?.throwIfAborted();
            const m = this.check();
            requireStructural(m.checkpoint === held.checkpoint && m.chain === held.chain && m.waves === held.waves,
              'metadata request checkpoint changed');
            if (active.request.type === 'commit') {
              requireStructural(!this.commitVerified && active.request.oid === this.scope.revision, 'metadata commit not selected');
            } else {
              const need = action(this.db, parseCheckpoint(m.checkpoint, this.scope), this.scope.tree.length);
              requireStructural(this.commitVerified && need.kind === 'need' && need.oid === active.request.oid,
                'metadata tree not selected by checkpoint');
            }
            this.checkNativeCustody();
            active.signal?.throwIfAborted();
            requireStructural(this.activeMetadata === active && !active.denied, 'metadata read permit no longer current');
          } catch (error) {
            active.denied = true; throw error;
          } finally { active.checking = false; }
        };
        active.permit = Object.freeze({ scopeKey: this.marker.scopeKey, request: active.request, assertCurrent });
      }
    } finally { active.checking = false; }
    active.permit.assertCurrent();
    return active.permit;
  }
  private async withMetadataRead<T>(request: MetadataRequest, signal: AbortSignal | undefined, read: () => Promise<T>): Promise<T> {
    requireStructural(this.busy && !this.closed && !this.activeMetadata, 'metadata reader reentry/closed');
    const active: ActiveMetadataRequest = { request: Object.freeze({...request}), signal };
    this.activeMetadata = active;
    try {
      signal?.throwIfAborted(); this.checkNativeCustody();
      const value = await read();
      signal?.throwIfAborted(); this.checkNativeCustody();
      // Existing structural readers use the shadow's original checks. A native
      // reader which requested a permit also has to finish under that witness.
      requireStructural(!active.denied, 'metadata read permit no longer current');
      active.permit?.assertCurrent();
      signal?.throwIfAborted(); this.checkNativeCustody();
      return value;
    } finally { this.activeMetadata = undefined; }
  }
  private async stageTree(reader: StructuralMetadataReader, oid: string, signal?: AbortSignal): Promise<void> {
    const width = this.scope.tree.length as 40 | 64, parser = new RawTreeFrames(width);
    let batch: TreeMember[] = [], bytes = 0;
    const flush = () => {
      if (!batch.length) return;
      this.tx(() => {
        signal?.throwIfAborted();
        requireStructural(this.db.prepare('SELECT sealed FROM metadata_objects WHERE oid=?').get(oid)?.sealed === 0, 'metadata tree not provisional');
        const insert = this.db.prepare('INSERT INTO tree_members VALUES(?,?,?,?,?,?)');
        for (const e of batch) insert.run(oid, e.name, nativeKey(e.name, e.type), e.mode, e.type, e.oid);
      }, signal); batch = []; bytes = 0;
    };
    const emit = (row: TreeMember) => {
      const cost = treeMemberBytes(row); requireStructural(cost <= limits.bytes, 'single member exceeds batch bytes');
      if (batch.length === limits.rows || bytes + cost > limits.bytes) flush(); batch.push(row); bytes += cost;
    };
    const begin = (header: MetadataHeader) => {
      this.tx(() => {
        signal?.throwIfAborted();
        const old = this.db.prepare('SELECT sealed FROM metadata_objects WHERE oid=?').get(oid);
        requireStructural(!old || old.sealed === 0, 'attempt to rewrite verified object');
        this.db.prepare('INSERT INTO metadata_objects VALUES(?,?,0) ON CONFLICT(oid) DO UPDATE SET bytes=excluded.bytes').run(oid, header.bytes);
      }, signal);
      // Retire stale unsealed object rows in bounded transactions before retry.
      while (this.tx(() => this.db.prepare('DELETE FROM tree_members WHERE tree=? AND name IN (SELECT name FROM tree_members WHERE tree=? ORDER BY name LIMIT ?)').run(oid, oid, limits.rows).changes, signal) > 0) {
        signal?.throwIfAborted();
      }
    };
    const request = { oid, type: 'tree' } as const;
    const header = await this.withMetadataRead(request, signal, () =>
      streamMetadata(reader, request, width, () => { this.check(); }, (_h, chunk) => parser.accept(chunk, emit), signal, begin));
    signal?.throwIfAborted(); this.checkNativeCustody();
    parser.finish(); flush(); this.check(); verifyTree(this.db, oid, header.bytes, width, () => { signal?.throwIfAborted(); this.check(); });
    signal?.throwIfAborted();
    this.tx(() => { signal?.throwIfAborted(); requireStructural(this.db.prepare('UPDATE metadata_objects SET sealed=1 WHERE oid=? AND sealed=0 AND bytes=?').run(oid, header.bytes).changes === 1, 'tree seal CAS lost'); }, signal);
  }
  private walkBatch(signal?: AbortSignal): string | null {
    return this.tx(m => {
      const cp = parseCheckpoint(m.checkpoint, this.scope); if (cp.phase === 'complete') return null;
      const lo = cp.next, hash = createHash('sha256'); let actions = 0, rows = 0, bytes = 0, needOid: string | null = null;
      const insert = this.db.prepare('INSERT INTO inventory VALUES(?,?,?,?,?,?)'), folder = this.db.prepare('INSERT INTO folders VALUES(?,?,?)');
      while (actions < limits.actions && rows < limits.rows) {
        const prior = limits.bytes - bytes < 2 * limits.pathBytes + 512 ? checkpointText(cp) : undefined;
        const a = action(this.db, cp, this.scope.tree.length);
        if (a.kind === 'need') { needOid = a.oid; break; }
        if (a.kind === 'done') break;
        if (a.kind === 'row') {
          const line = structuralLine(a.row), size = Buffer.byteLength(line); requireStructural(size <= limits.bytes, 'single raw row exceeds batch profile');
          if (bytes + size > limits.bytes) { requireStructural(prior !== undefined, 'row size bound invariant'); Object.assign(cp, parseCheckpoint(prior, this.scope)); break; }
          insert.run(a.row.ordinal, hexBytes(a.row.pathHex), a.parent, a.row.mode, a.row.type, a.row.oid);
          hash.update(line); bytes += size; rows++;
        } else folder.run(hexBytes(a.folder.pathHex, true), a.folder.direct, a.folder.leaves);
        actions++;
      }
      if (actions) {
        const next = checkpointText(cp), rowsHash = hash.digest('hex'), chain = chainValue(m.scope_key, m.waves, lo, cp.next, actions, m.chain, rowsHash, next);
        this.db.prepare('INSERT INTO waves VALUES(?,?,?,?,?,?,?,?)').run(m.waves, lo, cp.next, actions, m.chain, rowsHash, next, chain);
        this.db.prepare('UPDATE shadow_meta SET checkpoint=?,waves=?,chain=? WHERE id=1').run(next, addCounter(m.waves), chain);
      }
      return needOid;
    }, signal);
  }
  /** One bounded row wave and, if needed, a streamed metadata object with
   * bounded writes. Scheduler explicitly requests further steps; no row cap. */
  async step(reader: StructuralMetadataReader, signal?: AbortSignal): Promise<StructuralStageProgress> {
    requireStructural(!this.busy && !this.closed, 'structural writer reentry/closed'); this.busy = true;
    try {
      signal?.throwIfAborted(); this.checkNativeCustody();
      if (!this.commitVerified) {
        await this.withMetadataRead({ oid: this.scope.revision, type: 'commit' }, signal, () =>
          verifyStructuralCommit(reader, this.scope.revision, this.scope.tree, this.scope.tree.length as 40 | 64, () => { this.check(); }, signal));
        signal?.throwIfAborted(); this.checkNativeCustody();
        this.tx(m => { signal?.throwIfAborted(); if (parseCheckpoint(m.checkpoint, this.scope).phase === 'need-commit')
          this.db.prepare('UPDATE shadow_meta SET checkpoint=? WHERE id=1').run(checkpointText(initial(this.scope.tree))); }, signal);
        this.commitVerified = true;
        const p = this.progress(); signal?.throwIfAborted(); return p;
      }
      const state = this.check(); signal?.throwIfAborted();
      if (state.seal !== null && this.sealedVersion !== undefined) {
        this.checkSealed(); const p = this.progress(); signal?.throwIfAborted(); return p;
      }
      const needed = this.walkBatch(signal); if (needed !== null) await this.stageTree(reader, needed, signal);
      signal?.throwIfAborted(); this.checkNativeCustody();
      const p = this.progress(); signal?.throwIfAborted();
      if (p.phase === 'complete') {
        // Complete immutable-candidate verification AND seal use the same locked
        // snapshot. This is a private staging DB, not a production Store lock.
        const version = this.tx(m => {
          const cp = parseCheckpoint(m.checkpoint, this.scope);
          const current = () => { this.check(); signal?.throwIfAborted(); };
          replay(this.db, m, this.scope, current);
          const receipt = JSON.stringify(finalReceipt(this.db, m, cp, this.scope.tree.length, current));
          requireStructural(m.seal === null || m.seal === receipt, 'final candidate receipt changed');
          this.db.prepare('UPDATE shadow_meta SET seal=? WHERE id=1').run(receipt);
          return dataVersion(this.db);
        }, signal);
        this.bindSealed(version);
      }
      const result = this.progress(); signal?.throwIfAborted(); return result;
    } finally { this.busy = false; }
  }
  private bindSealed(version: number): void {
    this.check(); requireStructural(dataVersion(this.db) === version, 'sealed candidate modified before physical bind');
    const stamp = JSON.stringify(fileStamp(join(this.directory, databaseName)));
    requireStructural(dataVersion(this.db) === version, 'sealed candidate modified during physical bind');
    this.sealedVersion = version; this.sealedStamp = stamp;
  }
  private checkSealed(): void {
    requireStructural(this.sealedVersion !== undefined && this.sealedStamp !== undefined &&
      dataVersion(this.db) === this.sealedVersion && JSON.stringify(fileStamp(join(this.directory, databaseName))) === this.sealedStamp,
      'sealed candidate physical generation changed');
  }
  private readSealed<T>(read: (receipt: SealedStructuralCandidate) => T): T {
    requireStructural(!this.busy && !this.closed && this.commitVerified, 'candidate not sealed/current'); this.checkSealed();
    let open = false;
    try {
      // Each private bounded read uses a consistent snapshot; external SQLite
      // writes invalidate the local seal binding rather than silently serving
      // newer mutable rows. No same-UID malicious raw-byte sandbox guarantee.
      this.db.exec('BEGIN'); open = true;
      const m = this.check(); requireStructural(m.seal !== null, 'candidate not sealed/current');
      this.checkSealed(); const receipt = parseSeal(m.seal, m, parseCheckpoint(m.checkpoint, this.scope));
      const value = read(receipt); this.check(); this.checkSealed(); this.db.exec('COMMIT'); open = false;
      this.check(); this.checkSealed(); return value;
    } catch (e) { if (open) this.db.exec('ROLLBACK'); throw e; }
  }
  receipt(): SealedStructuralCandidate { return this.readSealed(receipt => receipt); }
  page(afterOrdinal: number, limit: number = limits.pageRows): readonly RawStructuralRow[] {
    requireStructural(Number.isSafeInteger(afterOrdinal) && afterOrdinal >= -1 && Number.isSafeInteger(limit) && limit > 0 && limit <= limits.pageRows, 'invalid structural page');
    return this.readSealed(() => {
      const out: RawStructuralRow[] = []; let bytes = 0;
      for (const r of this.db.prepare('SELECT * FROM inventory WHERE ordinal>? ORDER BY ordinal LIMIT ?').iterate(afterOrdinal, limit)) {
        const row = rowObject(r, this.scope.tree.length), size = Buffer.byteLength(structuralLine(row));
        requireStructural(size <= limits.pageBytes, 'single raw row exceeds page profile');
        if (bytes + size > limits.pageBytes) break;
        bytes += size; out.push(row);
      }
      return out;
    });
  }
  folder(pathHex: string): FolderSummary | undefined {
    requireStructural(pathHex.length <= 2 * limits.pathBytes, 'raw folder path exceeds profile');
    return this.readSealed(() => {
      const path = hexBytes(pathHex, true), row = this.db.prepare('SELECT direct,leaves FROM folders WHERE path=?').get(path);
      return row ? { pathHex, direct: counter(row.direct), leaves: counter(row.leaves) } : undefined;
    });
  }
  close(): void { requireStructural(!this.busy && !this.closed, 'structural writer busy/closed'); this.closed = true; this.db.close(); }
}
