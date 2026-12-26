import type { GraphStore, SnapshotRecord, SnapshotKey } from '../indexing/index.ts';
import type { EmbeddingStore } from '../embeddings/index.ts';
import type { SummaryStore } from '../summary/index.ts';
import type { SieCache } from '../sie/index.ts';
import type { ViewCache } from '../views/index.ts';
import { assertRequiredRepositoryFence, currentRepositoryFence, outwardContentDigest, outwardRepositoryKey, scopedContentKey, scopedRepositoryKey } from '../access/index.ts';

import { assertStorageCapacity, StorageCapacityError, storageCapacityEnabled } from '../capacity/index.ts';

// Deliberately conservative: payload, indexes, SQLite pages plus WAL growth.
// Walk structured facts without building another large serialized graph in memory.
const KiB=1024;
function payloadBytes(value:unknown):number {
  if(typeof value==='string')return Math.max(Buffer.byteLength(value),value.length*2)+16;
  if(value===undefined||value===null||typeof value==='boolean'||typeof value==='number')return 24;
  if(ArrayBuffer.isView(value))return value.byteLength+64;
  if(Array.isArray(value))return value.reduce((total:number,item)=>total+payloadBytes(item),64);
  if(typeof value==='object')return Object.entries(value).reduce((total,[key,item])=>total+payloadBytes(key)+payloadBytes(item),64);
  return 64;
}
const growth=(value:unknown,rows=1)=>storageCapacityEnabled()?64*KiB+payloadBytes(value)*4+rows*2*KiB:64*KiB;
const smallGrowth=64*KiB;

type Atomic = <T>(work: () => T) => T;
const direct: Atomic = work => work();
function guarded(atomic: Atomic, strict: boolean) {
  const read = <T>(work: () => T): T => {
    assertRequiredRepositoryFence(strict);
    const result = work();
    assertRequiredRepositoryFence(strict);
    return result;
  };
  // Acquire the DB lock first and recheck before and after the actual SQL write.
  const write = <T>(bytes:number,work: () => T): T => {
    assertRequiredRepositoryFence(strict);
    const checked=()=>{
      assertStorageCapacity('database',bytes,1);
      const result=read(work);
      assertStorageCapacity('database',0,0);
      return result;
    };
    return currentRepositoryFence() ? atomic(checked) : checked();
  };
  return { read, write };
}
const snapshot = (value: SnapshotRecord): SnapshotRecord => ({ ...value, repository: outwardRepositoryKey(value.repository) });
const key = <T extends SnapshotKey>(value: T): T => ({ ...value, repository: scopedRepositoryKey(value.repository) });
/** SQL keys remain private. All user-facing graph rows retain the public owner/name. */
export function scopeGraphStore(raw: GraphStore, atomic: Atomic = direct, strict = false): GraphStore {
  const { read, write } = guarded(atomic, strict);
  return {
    findSnapshot(value) { const result = read(() => raw.findSnapshot(key(value))); return result && snapshot(result); },
    publishSnapshot(value) { const result = write(growth(value,value.facts.nodes.length+value.facts.edges.length+value.facts.gaps.length+1),() => raw.publishSnapshot(key(value))); return { ...result, snapshot: snapshot(result.snapshot) }; },
    readSlice(value) { const result = read(() => raw.readSlice(key(value))); return { ...result, snapshot: snapshot(result.snapshot) }; },
    readNodes(value, filter) { return read(() => raw.readNodes(key(value), filter)); },
    readGaps(value, filter) { return read(() => raw.readGaps(key(value), filter)); },
    readNode(value, id) { return read(() => raw.readNode(key(value), id)); },
    readScope(value) { return read(() => raw.readScope(key(value))); },
    readImporters(value, paths) { return read(() => raw.readImporters(key(value), paths)); },
    readParse(repository, blob, path) { return read(() => raw.readParse(scopedRepositoryKey(repository), blob, path)); },
    saveParse(repository, blob, path, parse) { write(growth(parse),() => raw.saveParse(scopedRepositoryKey(repository), blob, path, parse)); },
    countParses(repository) { return read(() => raw.countParses(scopedRepositoryKey(repository))); },
    removeParses(repository) { write(smallGrowth,() => raw.removeParses(scopedRepositoryKey(repository))); },
    readIncoming(value, target, filter) { return read(() => raw.readIncoming(key(value), target, filter)); },
  };
}
export function scopeViewCache(raw: ViewCache, atomic: Atomic = direct, strict = false): ViewCache {
  const { read, write } = guarded(atomic, strict);
  return {
    get(value, now) {
      const internal=()=>({...value,repository:scopedRepositoryKey(value.repository)});
      try{return write(smallGrowth,()=>raw.get(internal(),now));}
      catch(error){
        if(!(error instanceof StorageCapacityError)||!raw.peek)throw error;
        return read(()=>raw.peek!(internal()));
      }
    },
    peek(value){return read(()=>raw.peek?.({...value,repository:scopedRepositoryKey(value.repository)}));},
    put(value, body, now) { write(growth(body),() => raw.put({ ...value, repository: scopedRepositoryKey(value.repository) }, body, now)); },
    bytes() { return raw.bytes(); },
    removeRepository(repository) { write(smallGrowth,() => raw.removeRepository(scopedRepositoryKey(repository))); },
  };
}
export function scopeSummaryStore(raw: SummaryStore, atomic: Atomic = direct, strict = false): SummaryStore {
  const { read, write } = guarded(atomic, strict);
  return {
    get(cacheKey) { return read(() => raw.get(scopedContentKey(cacheKey))); },
    put(cacheKey, repository, model, summary, now) { write(growth(summary),() => raw.put(scopedContentKey(cacheKey), scopedRepositoryKey(repository), model, summary, now)); },
    removeRepository(repository) { write(smallGrowth,() => raw.removeRepository(scopedRepositoryKey(repository))); },
  };
}
export function scopeSieCache(raw: SieCache, atomic: Atomic = direct, strict = false): SieCache {
  const { read, write } = guarded(atomic, strict);
  return {
    get(cacheKey) { return read(() => raw.get(scopedContentKey(cacheKey))); },
    set(cacheKey, body) { write(growth(body),() => raw.set(scopedContentKey(cacheKey), body)); },
  };
}
export function scopeEmbeddingStore(raw: EmbeddingStore, atomic: Atomic = direct, strict = false): EmbeddingStore {
  const { read, write } = guarded(atomic, strict);
  return {
    getVectors(model, hashes) {
      assertRequiredRepositoryFence(strict);
      const pairs = hashes.map(hash => [hash, scopedContentKey(hash)] as const);
      const stored = read(() => raw.getVectors(model, pairs.map(([, internal]) => internal)));
      return new Map(pairs.flatMap(([original, internal]) => stored.has(internal) ? [[original, stored.get(internal)!] as const] : []));
    },
    putVectors(model, kind, entries, now) { write(growth(entries,entries.length),() => raw.putVectors(model, kind, entries.map(entry => ({ ...entry, hash: scopedContentKey(entry.hash) })), now)); },
    replaceUnits(repository, commit, units) {
      assertRequiredRepositoryFence(strict);
      const internal = scopedRepositoryKey(repository);
      write(growth(units,units.length),() => raw.replaceUnits(internal, commit, units.map(unit => ({ ...unit, repository: internal, hash: scopedContentKey(unit.hash) }))));
    },
    countUnits(repository, exceptCommit) { return read(() => raw.countUnits(scopedRepositoryKey(repository), exceptCommit)); },
    loadUnits(repository, commits, model, path) {
      return read(() => raw.loadUnits(scopedRepositoryKey(repository), commits, model, path)).map(unit => ({ ...unit, repository: outwardRepositoryKey(unit.repository), hash: outwardContentDigest(unit.hash) }));
    },
    setProgress(repository, commit, model, progress) { write(smallGrowth,() => raw.setProgress(scopedRepositoryKey(repository), commit, model, progress)); },
    progress(repository, commit, model) { return read(() => raw.progress(scopedRepositoryKey(repository), commit, model)); },
    removeRepository(repository) { write(smallGrowth,() => raw.removeRepository(scopedRepositoryKey(repository))); },
  };
}
