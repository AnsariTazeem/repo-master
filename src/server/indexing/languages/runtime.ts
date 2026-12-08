import { createRequire } from 'node:module';
import { Language, Parser, type Node } from 'web-tree-sitter';
import type { SourceSpan } from '../types.ts';

const require = createRequire(import.meta.url);

/** Grammar packages that ship an official WASM build, loaded the first time a file of that language is parsed. */
export const grammarPackages = {
  python: 'tree-sitter-python',
  go: 'tree-sitter-go',
  java: 'tree-sitter-java',
  rust: 'tree-sitter-rust',
} as const;

export type GrammarId = keyof typeof grammarPackages;

let ready: Promise<void> | undefined;
const grammars = new Map<GrammarId, Promise<Parser>>();
const loaded = new Map<GrammarId, Parser>();

/** Loads the parser for a grammar once. Failures are not cached, so a later call retries. */
export function loadGrammar(id: GrammarId): Promise<Parser> {
  const known = grammars.get(id);
  if (known) return known;
  const pending = (async () => {
    ready ??= Parser.init();
    await ready;
    const language = await Language.load(require.resolve(`${grammarPackages[id]}/${grammarPackages[id]}.wasm`));
    const parser = new Parser();
    parser.setLanguage(language);
    loaded.set(id, parser);
    return parser;
  })();
  grammars.set(id, pending);
  pending.catch(() => grammars.delete(id));
  return pending;
}

export function grammarParser(id: GrammarId): Parser {
  const parser = loaded.get(id);
  if (!parser) throw new Error(`The ${id} grammar is not loaded`);
  return parser;
}

/** Maps string offsets to 1-based line and column positions. */
export function lineIndex(text: string) {
  const starts = [0];
  for (let index = 0; index < text.length; index += 1) if (text.charCodeAt(index) === 10) starts.push(index + 1);
  const locate = (offset: number) => {
    let low = 0;
    let high = starts.length - 1;
    while (low < high) {
      const middle = (low + high + 1) >> 1;
      if (starts[middle] <= offset) low = middle;
      else high = middle - 1;
    }
    return { line: low + 1, column: offset - starts[low] + 1 };
  };
  return (start: number, end: number): SourceSpan => {
    const from = locate(start);
    const to = locate(end);
    return { startLine: from.line, startColumn: from.column, endLine: to.line, endColumn: to.column, startOffset: start, endOffset: end };
  };
}

export const named = (node: Node): Node[] => node.namedChildren.filter((child): child is Node => child !== null);
/** Node wrappers are created on each access, so nodes are compared by id. */
export const same = (left: Node | null | undefined, right: Node | null | undefined) => !!left && !!right && left.id === right.id;
export const field = (node: Node, name: string) => node.childForFieldName(name);

/** Parses text and passes the tree to `read`, then frees the tree. */
export function withTree<T>(id: GrammarId, text: string, read: (root: Node) => T): T {
  const tree = grammarParser(id).parse(text);
  if (!tree) throw new Error(`The ${id} grammar could not parse the file`);
  try {
    return read(tree.rootNode);
  } finally {
    tree.delete();
  }
}

export const isGrammarLoaded = (id: GrammarId) => loaded.has(id);
