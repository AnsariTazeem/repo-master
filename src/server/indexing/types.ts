export const indexerVersion = 'syntax-3';

export type NodeKind =
  | 'file' | 'function' | 'component' | 'class' | 'const'
  | 'method' | 'struct' | 'interface' | 'trait' | 'module' | 'enum' | 'type';
export type EdgeKind = 'imports' | 'calls' | 'renders' | 'reexports' | 'lazy-imports' | 'references';
/** How an edge target was determined: from the use site, through a lazy binding, or only down to its file. */
export type EdgeBasis = 'syntax' | 'lazy-binding' | 'file';
export type GapKind =
  | 'unresolved-module'
  | 'unresolved-export'
  | 'out-of-scope'
  | 'external-module'
  | 'dynamic-import'
  | 'unreadable-file'
  | 'budget';

/** Lines and columns are 1-based. Offsets are 0-based UTF-16 code units, end exclusive. */
export interface SourceSpan {
  startLine: number;
  startColumn: number;
  endLine: number;
  endColumn: number;
  startOffset: number;
  endOffset: number;
}

export interface GraphNode {
  id: string;
  kind: NodeKind;
  name: string;
  path: string;
  /** `typescript` for TypeScript and JavaScript sources, the language id for other indexed languages, otherwise the file extension. */
  language: string;
  exported: boolean;
  exportNames: string[];
  span?: SourceSpan;
}

export interface GraphEdge {
  kind: EdgeKind;
  source: string;
  target: string;
  /** File that contains the use site. */
  path: string;
  span: SourceSpan;
  basis: EdgeBasis;
}

export interface CoverageGap {
  kind: GapKind;
  path: string;
  specifier?: string;
  span?: SourceSpan;
  detail: string;
}

export interface GraphFacts {
  nodes: GraphNode[];
  edges: GraphEdge[];
  gaps: CoverageGap[];
}

export interface CoverageSummary {
  directories: string[];
  fileBudget: number;
  fileCount: number;
  sourceFileCount: number;
  omittedFiles: number;
  unresolvedCount: number;
  externalCount: number;
  outOfScopeCount: number;
  gapCount: number;
}
