import { artifactContentPrefix } from '../access/index.ts';
import type { DatabaseSync, SQLInputValue } from 'node:sqlite';
import type { EmbeddingProgress, EmbeddingUnit, Vector } from './types.ts';

export const embeddingMigration = `
  CREATE TABLE embedding_vectors (
    content_hash TEXT NOT NULL,
    model TEXT NOT NULL,
    kind TEXT NOT NULL,
    dense BLOB NOT NULL,
    sparse TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    PRIMARY KEY (content_hash, model)
  ) WITHOUT ROWID;
  CREATE TABLE embedding_units (
    repository TEXT NOT NULL,
    commit_sha TEXT NOT NULL,
    path TEXT NOT NULL,
    start_line INTEGER NOT NULL,
    end_line INTEGER NOT NULL,
    kind TEXT NOT NULL,
    node_id TEXT,
    name TEXT,
    content_hash TEXT NOT NULL,
    PRIMARY KEY (repository, commit_sha, path, start_line, end_line)
  ) WITHOUT ROWID;
  CREATE INDEX embedding_units_hash ON embedding_units (content_hash);
  CREATE TABLE embedding_progress (
    repository TEXT NOT NULL,
    commit_sha TEXT NOT NULL,
    model TEXT NOT NULL,
    status TEXT NOT NULL,
    done INTEGER NOT NULL,
    total INTEGER NOT NULL,
    capped INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (repository, commit_sha, model)
  ) WITHOUT ROWID;
`;

/** Vectors of embedded questions that are kept for reuse. */
const queryCacheSize = 2000;
const hashesPerStatement = 400;

export interface StoredUnit extends EmbeddingUnit {
  vector: Vector;
}

export interface EmbeddingStore {
  /** Vectors stored for the given content hashes, by hash. */
  getVectors(model: string, hashes: string[]): Map<string, Vector>;
  putVectors(model: string, kind: 'code' | 'query', entries: Array<{ hash: string; vector: Vector }>, now?: number): void;
  /** Replaces the units of one revision. */
  replaceUnits(repository: string, commit: string, units: EmbeddingUnit[]): void;
  /** Units of the repository outside `exceptCommit`, which count against the repository's chunk cap. */
  countUnits(repository: string, exceptCommit?: string): number;
  /** Units of the given revisions that have a vector for `model`, optionally for one path. */
  loadUnits(repository: string, commits: string[], model: string, path?: string): StoredUnit[];
  setProgress(repository: string, commit: string, model: string, progress: EmbeddingProgress): void;
  progress(repository: string, commit: string, model: string): EmbeddingProgress | undefined;
  /** Forgets the units and progress of a repository and the vectors that no unit uses any more. */
  removeRepository(repository: string): void;
}

const encodeDense = (dense: Float32Array) => new Uint8Array(dense.buffer, dense.byteOffset, dense.byteLength);
const decodeDense = (blob: Uint8Array) => {
  const copy = new Uint8Array(blob.byteLength);
  copy.set(blob);
  return new Float32Array(copy.buffer);
};

const toVector = (row: Record<string, unknown>): Vector => ({
  dense: decodeDense(row.dense as Uint8Array),
  sparse: JSON.parse(String(row.sparse)) as Vector['sparse'],
});

export function createEmbeddingStore(db: DatabaseSync): EmbeddingStore {
  const upsert = db.prepare(
    'INSERT OR REPLACE INTO embedding_vectors (content_hash, model, kind, dense, sparse, created_at) VALUES (?, ?, ?, ?, ?, ?)',
  );
  const inTransaction = <T>(work: () => T): T => {
    if (db.isTransaction) return work();
    db.exec('BEGIN IMMEDIATE');
    try {
      const result = work();
      db.exec('COMMIT');
      return result;
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
  };

  return {
    getVectors(model, hashes) {
      const found = new Map<string, Vector>();
      const unique = [...new Set(hashes)];
      for (let start = 0; start < unique.length; start += hashesPerStatement) {
        const part = unique.slice(start, start + hashesPerStatement);
        const rows = db
          .prepare(`SELECT content_hash, dense, sparse FROM embedding_vectors WHERE model = ? AND content_hash IN (${part.map(() => '?').join(', ')})`)
          .all(model, ...part);
        for (const row of rows) found.set(String(row.content_hash), toVector(row));
      }
      return found;
    },

    putVectors(model, kind, entries, now = Date.now()) {
      inTransaction(() => {
        for (const { hash, vector } of entries) {
          upsert.run(hash, model, kind, encodeDense(vector.dense), JSON.stringify(vector.sparse), now);
        }
        if (kind === 'query' && entries.length) {
          const prefixes = new Set(entries.map(({hash}) => artifactContentPrefix(hash)));
          if (prefixes.size !== 1) throw new Error('Query vectors cross repository namespaces.');
          const prefix = prefixes.values().next().value;
          if (prefix) {
            db.prepare(
              "DELETE FROM embedding_vectors WHERE kind='query' AND content_hash >= ? AND content_hash < ? AND (content_hash,model) NOT IN " +
              "(SELECT content_hash,model FROM embedding_vectors WHERE kind='query' AND content_hash >= ? AND content_hash < ? ORDER BY created_at DESC LIMIT ?)",
            ).run(prefix, prefix+'~', prefix, prefix+'~', queryCacheSize);
          } else {
            db.prepare(
              "DELETE FROM embedding_vectors WHERE kind='query' AND content_hash NOT LIKE 'artifact:%' AND content_hash NOT LIKE 'retained:%' AND (content_hash,model) NOT IN " +
              "(SELECT content_hash,model FROM embedding_vectors WHERE kind='query' AND content_hash NOT LIKE 'artifact:%' AND content_hash NOT LIKE 'retained:%' ORDER BY created_at DESC LIMIT ?)",
            ).run(queryCacheSize);
          }
        }
      });
    },

    replaceUnits(repository, commit, units) {
      inTransaction(() => {
        db.prepare('DELETE FROM embedding_units WHERE repository = ? AND commit_sha = ?').run(repository, commit);
        const insert = db.prepare(
          `INSERT OR IGNORE INTO embedding_units (repository, commit_sha, path, start_line, end_line, kind, node_id, name, content_hash)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        );
        for (const unit of units) {
          insert.run(repository, commit, unit.path, unit.startLine, unit.endLine, unit.kind, unit.nodeId ?? null, unit.name ?? null, unit.hash);
        }
      });
    },

    countUnits(repository, exceptCommit = '') {
      const row = db
        .prepare('SELECT COUNT(*) AS total FROM embedding_units WHERE repository = ? AND commit_sha != ?')
        .get(repository, exceptCommit) as { total: number };
      return Number(row.total);
    },

    loadUnits(repository, commits, model, path) {
      if (!commits.length) return [];
      const conditions = ['u.repository = ?', `u.commit_sha IN (${commits.map(() => '?').join(', ')})`, 'v.model = ?'];
      const params: SQLInputValue[] = [repository, ...commits, model];
      if (path !== undefined) {
        conditions.push('u.path = ?');
        params.push(path);
      }
      const rows = db
        .prepare(
          `SELECT u.commit_sha, u.path, u.start_line, u.end_line, u.kind, u.node_id, u.name, u.content_hash, v.dense, v.sparse
           FROM embedding_units u JOIN embedding_vectors v ON v.content_hash = u.content_hash
           WHERE ${conditions.join(' AND ')} ORDER BY u.commit_sha, u.path, u.start_line, u.end_line`,
        )
        .all(...params);
      return rows.map((row) => ({
        repository,
        commit: String(row.commit_sha),
        path: String(row.path),
        startLine: Number(row.start_line),
        endLine: Number(row.end_line),
        kind: row.kind as EmbeddingUnit['kind'],
        ...(row.node_id === null ? {} : { nodeId: String(row.node_id) }),
        ...(row.name === null ? {} : { name: String(row.name) }),
        hash: String(row.content_hash),
        vector: toVector(row),
      }));
    },

    setProgress(repository, commit, model, progress) {
      db.prepare(
        `INSERT OR REPLACE INTO embedding_progress (repository, commit_sha, model, status, done, total, capped) VALUES (?, ?, ?, ?, ?, ?, ?)`,
      ).run(repository, commit, model, progress.status, progress.done, progress.total, progress.capped ? 1 : 0);
    },

    progress(repository, commit, model) {
      const row = db
        .prepare('SELECT status, done, total, capped FROM embedding_progress WHERE repository = ? AND commit_sha = ? AND model = ?')
        .get(repository, commit, model);
      if (!row) return undefined;
      return {
        status: row.status as EmbeddingProgress['status'],
        done: Number(row.done),
        total: Number(row.total),
        ...(row.capped ? { capped: true } : {}),
      };
    },

    removeRepository(repository) {
      inTransaction(() => {
        // Only collect vectors belonging to this explicit eviction. An unrelated
        // unreferenced vector may belong to retained historical data.
        db.prepare(
          "DELETE FROM embedding_vectors WHERE kind = 'code' AND content_hash IN (SELECT content_hash FROM embedding_units WHERE repository = ?) " +
          "AND NOT EXISTS (SELECT 1 FROM embedding_units u WHERE u.content_hash = embedding_vectors.content_hash AND u.repository <> ?)",
        ).run(repository, repository);
        db.prepare('DELETE FROM embedding_units WHERE repository = ?').run(repository);
        db.prepare('DELETE FROM embedding_progress WHERE repository = ?').run(repository);
      });
    },
  };
}
