import type { GraphStore, SnapshotRecord, SnapshotKey } from '../indexing/index.ts';
import type { EmbeddingStore } from '../embeddings/index.ts';
import type { SummaryStore } from '../summary/index.ts';
import type { SieCache } from '../sie/index.ts';
import type { ViewCache } from '../views/index.ts';
import { assertRepositoryFence, currentRepositoryFence, outwardRepositoryKey, scopedContentKey, scopedRepositoryKey } from './operation-scope.ts';

type Atomic = <T>(work: () => T) => T;
const direct: Atomic = work => work();
const read = <T>(work: () => T): T => {
  assertRepositoryFence();
  const result = work();
  assertRepositoryFence();
  return result;
};
/** Acquire the database write lock first, and roll back on an expired grant during synchronous publication. */
const write = <T>(atomic: Atomic, work: () => T): T => currentRepositoryFence() ? atomic(() => read(work)) : work();
const snapshot = (value: SnapshotRecord): SnapshotRecord => ({ ...value, repository: outwardRepositoryKey(value.repository) });
const key = <T extends SnapshotKey>(value: T): T => ({ ...value, repository: scopedRepositoryKey(value.repository) });
/** SQL keys remain private. All user-facing graph rows retain the public owner/name. */
export function scopeGraphStore(raw: GraphStore, atomic: Atomic = direct): GraphStore {
  return {
    findSnapshot(value) { const result = read(() => raw.findSnapshot(key(value))); return result && snapshot(result); },
    publishSnapshot(value) { const result = write(atomic, () => raw.publishSnapshot(key(value))); return { ...result, snapshot: snapshot(result.snapshot) }; },
    readSlice(value) { const result = read(() => raw.readSlice(key(value))); return { ...result, snapshot: snapshot(result.snapshot) }; },
    readNodes(value, filter) { return read(() => raw.readNodes(key(value), filter)); },
    readGaps(value, filter) { return read(() => raw.readGaps(key(value), filter)); },
    readNode(value, id) { return read(() => raw.readNode(key(value), id)); },
    readScope(value) { return read(() => raw.readScope(key(value))); },
    readImporters(value, paths) { return read(() => raw.readImporters(key(value), paths)); },
    readParse(repository, blob, path) { return read(() => raw.readParse(scopedRepositoryKey(repository), blob, path)); },
    saveParse(repository, blob, path, parse) { write(atomic, () => raw.saveParse(scopedRepositoryKey(repository), blob, path, parse)); },
    countParses(repository) { return read(() => raw.countParses(scopedRepositoryKey(repository))); },
    removeParses(repository) { write(atomic, () => raw.removeParses(scopedRepositoryKey(repository))); },
    readIncoming(value, target, filter) { return read(() => raw.readIncoming(key(value), target, filter)); },
  };
}
export function scopeViewCache(raw: ViewCache, atomic: Atomic = direct): ViewCache {
  return {
    get(value, now) { return write(atomic, () => raw.get({ ...value, repository: scopedRepositoryKey(value.repository) }, now)); },
    put(value, body, now) { write(atomic, () => raw.put({ ...value, repository: scopedRepositoryKey(value.repository) }, body, now)); },
    bytes() { return raw.bytes(); },
    removeRepository(repository) { write(atomic, () => raw.removeRepository(scopedRepositoryKey(repository))); },
  };
}
export function scopeSummaryStore(raw: SummaryStore, atomic: Atomic = direct): SummaryStore {
  return {
    get(cacheKey) { return read(() => raw.get(scopedContentKey(cacheKey))); },
    put(cacheKey, repository, model, summary, now) { write(atomic, () => raw.put(scopedContentKey(cacheKey), scopedRepositoryKey(repository), model, summary, now)); },
    removeRepository(repository) { write(atomic, () => raw.removeRepository(scopedRepositoryKey(repository))); },
  };
}
export function scopeSieCache(raw: SieCache, atomic: Atomic = direct): SieCache {
  return {
    get(cacheKey) { return read(() => raw.get(scopedContentKey(cacheKey))); },
    set(cacheKey, body) { write(atomic, () => raw.set(scopedContentKey(cacheKey), body)); },
  };
}
export function scopeEmbeddingStore(raw: EmbeddingStore, atomic: Atomic = direct): EmbeddingStore {
  return {
    getVectors(model, hashes) {
      const pairs = hashes.map(hash => [hash, scopedContentKey(hash)] as const);
      const stored = read(() => raw.getVectors(model, pairs.map(([, internal]) => internal)));
      return new Map(pairs.flatMap(([original, internal]) => stored.has(internal) ? [[original, stored.get(internal)!] as const] : []));
    },
    putVectors(model, kind, entries, now) { write(atomic, () => raw.putVectors(model, kind, entries.map(entry => ({ ...entry, hash: scopedContentKey(entry.hash) })), now)); },
    replaceUnits(repository, commit, units) {
      const internal = scopedRepositoryKey(repository);
      write(atomic, () => raw.replaceUnits(internal, commit, units.map(unit => ({ ...unit, repository: internal, hash: scopedContentKey(unit.hash) }))));
    },
    countUnits(repository, exceptCommit) { return read(() => raw.countUnits(scopedRepositoryKey(repository), exceptCommit)); },
    loadUnits(repository, commits, model, path) {
      return read(() => raw.loadUnits(scopedRepositoryKey(repository), commits, model, path)).map(unit => ({ ...unit, repository: outwardRepositoryKey(unit.repository) }));
    },
    setProgress(repository, commit, model, progress) { write(atomic, () => raw.setProgress(scopedRepositoryKey(repository), commit, model, progress)); },
    progress(repository, commit, model) { return read(() => raw.progress(scopedRepositoryKey(repository), commit, model)); },
    removeRepository(repository) { write(atomic, () => raw.removeRepository(scopedRepositoryKey(repository))); },
  };
}
