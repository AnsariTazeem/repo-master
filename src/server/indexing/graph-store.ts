import type { DatabaseSync, SQLInputValue } from 'node:sqlite';
import { indexerVersion, type CoverageGap, type CoverageSummary, type EdgeKind, type GraphEdge, type GraphFacts, type GraphNode, type SourceSpan } from './types.ts';

export const graphMigration = `
  CREATE TABLE graph_snapshots (
    id INTEGER PRIMARY KEY,
    repository TEXT NOT NULL,
    commit_sha TEXT NOT NULL,
    indexer_version TEXT NOT NULL,
    coverage TEXT NOT NULL,
    indexed_at TEXT NOT NULL,
    duration_ms INTEGER NOT NULL,
    UNIQUE (repository, commit_sha, indexer_version)
  );
  CREATE TABLE graph_nodes (
    snapshot_id INTEGER NOT NULL REFERENCES graph_snapshots(id) ON DELETE CASCADE,
    id TEXT NOT NULL,
    kind TEXT NOT NULL,
    name TEXT NOT NULL,
    path TEXT NOT NULL,
    language TEXT NOT NULL,
    exported INTEGER NOT NULL,
    export_names TEXT NOT NULL,
    start_line INTEGER, start_column INTEGER, end_line INTEGER, end_column INTEGER,
    start_offset INTEGER, end_offset INTEGER,
    PRIMARY KEY (snapshot_id, id)
  ) WITHOUT ROWID;
  CREATE INDEX graph_nodes_path ON graph_nodes (snapshot_id, path);
  CREATE TABLE graph_edges (
    id INTEGER PRIMARY KEY,
    snapshot_id INTEGER NOT NULL,
    kind TEXT NOT NULL,
    source TEXT NOT NULL,
    target TEXT NOT NULL,
    path TEXT NOT NULL,
    start_line INTEGER NOT NULL, start_column INTEGER NOT NULL, end_line INTEGER NOT NULL, end_column INTEGER NOT NULL,
    start_offset INTEGER NOT NULL, end_offset INTEGER NOT NULL,
    basis TEXT NOT NULL,
    FOREIGN KEY (snapshot_id, source) REFERENCES graph_nodes (snapshot_id, id) ON DELETE CASCADE,
    FOREIGN KEY (snapshot_id, target) REFERENCES graph_nodes (snapshot_id, id) ON DELETE CASCADE
  );
  CREATE INDEX graph_edges_outbound ON graph_edges (snapshot_id, source, kind, id);
  CREATE INDEX graph_edges_inbound ON graph_edges (snapshot_id, target, kind, id);
  CREATE TABLE graph_gaps (
    id INTEGER PRIMARY KEY,
    snapshot_id INTEGER NOT NULL REFERENCES graph_snapshots(id) ON DELETE CASCADE,
    kind TEXT NOT NULL,
    path TEXT NOT NULL,
    specifier TEXT,
    start_line INTEGER, start_column INTEGER, end_line INTEGER, end_column INTEGER,
    start_offset INTEGER, end_offset INTEGER,
    detail TEXT NOT NULL
  );
  CREATE INDEX graph_gaps_snapshot ON graph_gaps (snapshot_id, kind, path);
`;

export interface SnapshotKey {
  repository: string;
  commit: string;
  indexerVersion?: string;
}

export interface SnapshotRecord {
  id: number;
  repository: string;
  commit: string;
  indexerVersion: string;
  indexedAt: string;
  durationMs: number;
  coverage: CoverageSummary;
}

export interface PublishInput extends SnapshotKey {
  facts: GraphFacts;
  coverage: CoverageSummary;
  durationMs: number;
}

export type SliceDirection = 'outbound' | 'inbound' | 'both';

export interface SliceRequest extends SnapshotKey {
  /** Node ids to start from. */
  seeds: string[];
  direction?: SliceDirection;
  /** Restrict traversal to these relation kinds. */
  kinds?: EdgeKind[];
  maxDepth?: number;
  maxNodes?: number;
  maxEdgesPerNode?: number;
}

export interface GraphSlice {
  snapshot: SnapshotRecord;
  nodes: GraphNode[];
  edges: Array<GraphEdge & { id: number }>;
  /** True when a limit stopped the traversal before the whole neighbourhood was returned. */
  truncated: boolean;
  limits: { maxDepth: number; maxNodes: number; maxEdgesPerNode: number };
}

export interface GraphStore {
  findSnapshot(key: SnapshotKey): SnapshotRecord | undefined;
  /** Writes a snapshot in one transaction. An existing snapshot for the same key is left untouched. */
  publishSnapshot(input: PublishInput): { snapshot: SnapshotRecord; created: boolean };
  readSlice(request: SliceRequest): GraphSlice;
  readNodes(key: SnapshotKey, filter: { path?: string; limit?: number }): GraphNode[];
  readGaps(key: SnapshotKey, filter?: { kind?: CoverageGap['kind']; path?: string; limit?: number }): CoverageGap[];
  readNode(key: SnapshotKey, id: string): GraphNode | undefined;
  /** Edges of the given kinds that end at `target`, oldest first, with the number of matching edges before `limit` applies. */
  readIncoming(key: SnapshotKey, target: string, filter: { kinds: EdgeKind[]; limit: number }): { edges: GraphEdge[]; total: number };
  /** Edges of the given kinds that start at `source`, oldest first. */
  readOutgoing(key: SnapshotKey, source: string, filter: { kinds: EdgeKind[]; limit: number }): GraphEdge[];
}

const sliceCaps = { maxDepth: 6, maxNodes: 1000, maxEdgesPerNode: 200 };
const sliceDefaults = { maxDepth: 2, maxNodes: 100, maxEdgesPerNode: 25 };
const spanColumns = ['start_line', 'start_column', 'end_line', 'end_column', 'start_offset', 'end_offset'] as const;

const spanValues = (span?: SourceSpan): SQLInputValue[] =>
  span ? [span.startLine, span.startColumn, span.endLine, span.endColumn, span.startOffset, span.endOffset] : [null, null, null, null, null, null];

type Row = Record<string, unknown>;
const readSpan = (row: Row): SourceSpan | undefined =>
  row.start_line === null || row.start_line === undefined
    ? undefined
    : {
        startLine: Number(row.start_line),
        startColumn: Number(row.start_column),
        endLine: Number(row.end_line),
        endColumn: Number(row.end_column),
        startOffset: Number(row.start_offset),
        endOffset: Number(row.end_offset),
      };

const toNode = (row: Row): GraphNode => ({
  id: String(row.id),
  kind: row.kind as GraphNode['kind'],
  name: String(row.name),
  path: String(row.path),
  language: String(row.language),
  exported: row.exported === 1,
  exportNames: JSON.parse(String(row.export_names)) as string[],
  ...(readSpan(row) ? { span: readSpan(row) } : {}),
});

const toEdge = (row: Row): GraphEdge & { id: number } => ({
  id: Number(row.id),
  kind: row.kind as EdgeKind,
  source: String(row.source),
  target: String(row.target),
  path: String(row.path),
  span: readSpan(row)!,
  basis: row.basis as GraphEdge['basis'],
});

const clamp = (value: number | undefined, fallback: number, cap: number) =>
  Math.min(cap, Math.max(1, Number.isInteger(value) ? (value as number) : fallback));

export function createGraphStore(db: DatabaseSync): GraphStore {
  const selectSnapshot = db.prepare(
    'SELECT id, repository, commit_sha, indexer_version, coverage, indexed_at, duration_ms FROM graph_snapshots WHERE repository = ? AND commit_sha = ? AND indexer_version = ?',
  );
  const toSnapshot = (row: Row): SnapshotRecord => ({
    id: Number(row.id),
    repository: String(row.repository),
    commit: String(row.commit_sha),
    indexerVersion: String(row.indexer_version),
    indexedAt: String(row.indexed_at),
    durationMs: Number(row.duration_ms),
    coverage: JSON.parse(String(row.coverage)) as CoverageSummary,
  });
  const findSnapshot = (key: SnapshotKey) => {
    const row = selectSnapshot.get(key.repository, key.commit, key.indexerVersion ?? indexerVersion);
    return row ? toSnapshot(row) : undefined;
  };
  const requireSnapshot = (key: SnapshotKey) => {
    const snapshot = findSnapshot(key);
    if (!snapshot) throw new Error(`No index for ${key.repository} at ${key.commit}`);
    return snapshot;
  };

  const insertSnapshot = db.prepare(
    'INSERT INTO graph_snapshots (repository, commit_sha, indexer_version, coverage, indexed_at, duration_ms) VALUES (?, ?, ?, ?, ?, ?)',
  );
  const insertNode = db.prepare(
    `INSERT INTO graph_nodes (snapshot_id, id, kind, name, path, language, exported, export_names, ${spanColumns.join(', ')}) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  const insertEdge = db.prepare(
    `INSERT INTO graph_edges (snapshot_id, kind, source, target, path, ${spanColumns.join(', ')}, basis) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  const insertGap = db.prepare(
    `INSERT INTO graph_gaps (snapshot_id, kind, path, specifier, ${spanColumns.join(', ')}, detail) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );

  return {
    findSnapshot,

    publishSnapshot(input) {
      const key = { repository: input.repository, commit: input.commit, indexerVersion: input.indexerVersion ?? indexerVersion };
      // Inside a caller's transaction the snapshot commits or rolls back with it.
      const own = !db.isTransaction;
      if (own) db.exec('BEGIN IMMEDIATE');
      try {
        const existing = findSnapshot(key);
        if (existing) {
          if (own) db.exec('COMMIT');
          return { snapshot: existing, created: false };
        }
        const { lastInsertRowid } = insertSnapshot.run(
          key.repository, key.commit, key.indexerVersion, JSON.stringify(input.coverage), new Date().toISOString(), Math.round(input.durationMs),
        );
        const snapshotId = Number(lastInsertRowid);
        for (const node of input.facts.nodes) {
          insertNode.run(snapshotId, node.id, node.kind, node.name, node.path, node.language, node.exported ? 1 : 0, JSON.stringify(node.exportNames), ...spanValues(node.span));
        }
        for (const edge of input.facts.edges) {
          insertEdge.run(snapshotId, edge.kind, edge.source, edge.target, edge.path, ...spanValues(edge.span), edge.basis);
        }
        for (const gap of input.facts.gaps) {
          insertGap.run(snapshotId, gap.kind, gap.path, gap.specifier ?? null, ...spanValues(gap.span), gap.detail);
        }
        const snapshot = findSnapshot(key)!;
        if (own) db.exec('COMMIT');
        return { snapshot, created: true };
      } catch (error) {
        if (own) db.exec('ROLLBACK');
        throw error;
      }
    },

    readSlice(request) {
      const snapshot = requireSnapshot(request);
      const limits = {
        maxDepth: clamp(request.maxDepth, sliceDefaults.maxDepth, sliceCaps.maxDepth),
        maxNodes: clamp(request.maxNodes, sliceDefaults.maxNodes, sliceCaps.maxNodes),
        maxEdgesPerNode: clamp(request.maxEdgesPerNode, sliceDefaults.maxEdgesPerNode, sliceCaps.maxEdgesPerNode),
      };
      const direction = request.direction ?? 'both';
      const kinds = request.kinds ?? [];
      const kindFilter = kinds.length ? ` AND kind IN (${kinds.map(() => '?').join(', ')})` : '';
      const adjacent = (column: 'source' | 'target') =>
        db.prepare(`SELECT * FROM graph_edges WHERE snapshot_id = ? AND ${column} = ?${kindFilter} ORDER BY id LIMIT ?`);
      const outbound = adjacent('source');
      const inbound = adjacent('target');
      const nodeById = db.prepare('SELECT * FROM graph_nodes WHERE snapshot_id = ? AND id = ?');

      let truncated = false;
      const nodes = new Map<string, GraphNode>();
      const edges = new Map<number, GraphEdge & { id: number }>();
      const admit = (id: string): boolean => {
        if (nodes.has(id)) return true;
        if (nodes.size >= limits.maxNodes) return false;
        const row = nodeById.get(snapshot.id, id);
        if (!row) return false;
        nodes.set(id, toNode(row));
        return true;
      };

      let frontier: string[] = [];
      for (const seed of request.seeds) {
        if (admit(seed)) frontier.push(seed);
        else if (nodes.size >= limits.maxNodes) truncated = true;
      }
      const expanded = new Set<string>();
      for (let depth = 0; depth < limits.maxDepth && frontier.length > 0; depth += 1) {
        const next: string[] = [];
        for (const id of frontier) {
          if (expanded.has(id)) continue;
          expanded.add(id);
          const reads: Array<[ReturnType<typeof adjacent>, 'target' | 'source']> = [];
          if (direction !== 'inbound') reads.push([outbound, 'target']);
          if (direction !== 'outbound') reads.push([inbound, 'source']);
          for (const [statement, far] of reads) {
            const rows = statement.all(snapshot.id, id, ...kinds, limits.maxEdgesPerNode + 1);
            if (rows.length > limits.maxEdgesPerNode) truncated = true;
            for (const row of rows.slice(0, limits.maxEdgesPerNode)) {
              const edge = toEdge(row);
              const other = edge[far];
              if (!admit(other)) {
                if (nodes.size >= limits.maxNodes) truncated = true;
                continue;
              }
              edges.set(edge.id, edge);
              if (!expanded.has(other)) next.push(other);
            }
          }
        }
        frontier = next;
      }
      if (frontier.some((id) => !expanded.has(id))) truncated = true;

      return { snapshot, nodes: [...nodes.values()], edges: [...edges.values()].sort((a, b) => a.id - b.id), truncated, limits };
    },

    readNodes(key, filter) {
      const snapshot = requireSnapshot(key);
      const limit = clamp(filter.limit, 100, 1000);
      const rows = filter.path
        ? db.prepare('SELECT * FROM graph_nodes WHERE snapshot_id = ? AND path = ? ORDER BY id LIMIT ?').all(snapshot.id, filter.path, limit)
        : db.prepare('SELECT * FROM graph_nodes WHERE snapshot_id = ? ORDER BY id LIMIT ?').all(snapshot.id, limit);
      return rows.map(toNode);
    },

    readNode(key, id) {
      const snapshot = requireSnapshot(key);
      const row = db.prepare('SELECT * FROM graph_nodes WHERE snapshot_id = ? AND id = ?').get(snapshot.id, id);
      return row ? toNode(row) : undefined;
    },

    readIncoming(key, target, filter) {
      const snapshot = requireSnapshot(key);
      if (!filter.kinds.length) return { edges: [], total: 0 };
      const marks = filter.kinds.map(() => '?').join(', ');
      const where = `snapshot_id = ? AND target = ? AND kind IN (${marks})`;
      const params = [snapshot.id, target, ...filter.kinds];
      const rows = db.prepare(`SELECT * FROM graph_edges WHERE ${where} ORDER BY id LIMIT ?`).all(...params, Math.max(0, filter.limit));
      const { total } = db.prepare(`SELECT COUNT(*) AS total FROM graph_edges WHERE ${where}`).get(...params) as { total: number };
      return { edges: rows.map(toEdge), total: Number(total) };
    },

    readOutgoing(key, source, filter) {
      const snapshot = requireSnapshot(key);
      if (!filter.kinds.length) return [];
      const marks = filter.kinds.map(() => '?').join(', ');
      const rows = db
        .prepare(`SELECT * FROM graph_edges WHERE snapshot_id = ? AND source = ? AND kind IN (${marks}) ORDER BY id LIMIT ?`)
        .all(snapshot.id, source, ...filter.kinds, Math.max(0, filter.limit));
      return rows.map(toEdge);
    },

    readGaps(key, filter = {}) {
      const snapshot = requireSnapshot(key);
      const limit = clamp(filter.limit, 100, 1000);
      const conditions = ['snapshot_id = ?', ...(filter.kind ? ['kind = ?'] : []), ...(filter.path === undefined ? [] : ['path = ?'])];
      const params = [snapshot.id, ...(filter.kind ? [filter.kind] : []), ...(filter.path === undefined ? [] : [filter.path])];
      const rows = db.prepare(`SELECT * FROM graph_gaps WHERE ${conditions.join(' AND ')} ORDER BY id LIMIT ?`).all(...params, limit);
      return rows.map((row) => ({
        kind: row.kind as CoverageGap['kind'],
        path: String(row.path),
        ...(row.specifier === null ? {} : { specifier: String(row.specifier) }),
        ...(readSpan(row) ? { span: readSpan(row) } : {}),
        detail: String(row.detail),
      }));
    },
  };
}
