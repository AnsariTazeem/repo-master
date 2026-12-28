import type { NodeKind, SourceSpan } from '../types.ts';
import type { GrammarId } from './runtime.ts';

/** A declaration found in one file. */
export interface AdapterSymbol {
  name: string;
  kind: NodeKind;
  /** Type that declares this symbol, for methods. */
  container?: string;
  exported: boolean;
  span: SourceSpan;
}

/** A module, package or type brought into scope by an import or use statement. */
export interface AdapterImport {
  /** Module, package or path as written in the source. */
  specifier: string;
  /** Name that refers to the whole module in this file, such as `util` for `import "a/util"`. */
  alias?: string;
  /** Names imported from the module and the local names they are bound to. */
  names: Array<{ name: string; local: string }>;
  /** True for wildcard imports. */
  wildcard?: boolean;
  span: SourceSpan;
}

export interface AdapterReference {
  kind: 'call' | 'type';
  name: string;
  /** Dotted qualifier written before the name, such as `util` in `util.Run()`. */
  qualifier?: string;
  /** The call goes through the receiver of the enclosing method, such as `self` or `this`. */
  receiver?: boolean;
  /** A call without a receiver that may name a method of the enclosing type, as in Java. */
  enclosing?: boolean;
  /** Index of the enclosing symbol, or -1 for file-level code. */
  owner: number;
  span: SourceSpan;
}

export interface AdapterFile {
  /** Namespace shared by files that can use each other's names without an import. */
  unit: string;
  symbols: AdapterSymbol[];
  imports: AdapterImport[];
  references: AdapterReference[];
}

export interface RevisionContext {
  /** Every path in the revision. */
  revisionPaths: ReadonlySet<string>;
  /** Paths whose source is indexed. */
  scope: ReadonlySet<string>;
}

export type ImportLocation =
  | { state: 'resolved'; paths: string[]; /** The paths are every file of a package, so an edge needs a used name to pick one. */ package: boolean }
  | { state: 'external' | 'unresolved' | 'out-of-scope' };

interface AdapterDefinition {
  /** Language name shown in coverage text. */
  name: string;
  /** Value stored as the language of nodes. */
  id: string;
  extensions: readonly string[];
  grammar: GrammarId;
  parse(path: string, text: string): AdapterFile;
  /** Specifier of a module nested in `specifier`, for languages where a name imported from a module can itself be a module. */
  member?(specifier: string, name: string): string;
}

/** Only a resolver that does not receive an importing path can share a result across files. */
export type LanguageAdapter = AdapterDefinition & (
  | { locate(from: string, specifier: string, context: RevisionContext): ImportLocation; locateInRevision?: never }
  | { locateInRevision(specifier: string, context: RevisionContext): ImportLocation; locate?: never }
);
