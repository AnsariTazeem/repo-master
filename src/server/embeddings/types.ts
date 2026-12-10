/** Dense and sparse outputs of one text from the same model. */
export interface Vector {
  /** Unit length, so the dot product of two vectors is their cosine similarity. */
  dense: Float32Array;
  sparse: { indices: number[]; values: number[] };
}

export type UnitKind = 'symbol' | 'chunk';

/** A span of one pinned revision whose text is embedded. */
export interface EmbeddingUnit {
  repository: string;
  commit: string;
  path: string;
  startLine: number;
  endLine: number;
  kind: UnitKind;
  /** Graph node of a symbol unit. */
  nodeId?: string;
  name?: string;
  /** Hash of the text that was embedded; the key of its vector. */
  hash: string;
}

export interface EmbeddingProgress {
  status: 'running' | 'done' | 'unavailable';
  done: number;
  total: number;
  /** True when the per-repository chunk cap left units out. */
  capped?: boolean;
}
