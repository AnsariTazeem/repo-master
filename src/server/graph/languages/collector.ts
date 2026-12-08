import type { Node } from 'web-tree-sitter';
import type { NodeKind } from '../types.ts';
import type { AdapterFile, AdapterImport, AdapterReference, AdapterSymbol } from './adapter.ts';
import { lineIndex, named } from './runtime.ts';

/** Accumulates what an adapter finds while it walks a syntax tree. */
export class Collector {
  readonly symbols: AdapterSymbol[] = [];
  readonly imports: AdapterImport[] = [];
  readonly references: AdapterReference[] = [];
  unit = '';
  private readonly span: ReturnType<typeof lineIndex>;
  private readonly owners: number[] = [];

  constructor(text: string) {
    this.span = lineIndex(text);
  }

  spanOf(node: Node) {
    return this.span(node.startIndex, node.endIndex);
  }

  get owner() {
    return this.owners.length ? this.owners[this.owners.length - 1] : -1;
  }

  /** The type that declares the symbol currently being walked. */
  get container(): string | undefined {
    for (let index = this.owners.length - 1; index >= 0; index -= 1) {
      const symbol = this.symbols[this.owners[index]];
      if (symbol.container) return symbol.container;
      if (['class', 'struct', 'interface', 'trait', 'enum', 'type'].includes(symbol.kind)) return symbol.name;
    }
    return undefined;
  }

  /** Records a declaration. Everything walked inside `inside` belongs to it. */
  declare(name: string, kind: NodeKind, node: Node, options: { container?: string; exported: boolean }, inside?: () => void) {
    this.symbols.push({ name, kind, container: options.container, exported: options.exported, span: this.spanOf(node) });
    if (!inside) return this.symbols.length - 1;
    const index = this.symbols.length - 1;
    this.owners.push(index);
    try {
      inside();
    } finally {
      this.owners.pop();
    }
    return index;
  }

  reference(kind: AdapterReference['kind'], name: string, node: Node, extra: { qualifier?: string; receiver?: boolean; enclosing?: boolean } = {}) {
    this.references.push({ kind, name, owner: this.owner, span: this.spanOf(node), ...extra });
  }

  result(): AdapterFile {
    return { unit: this.unit, symbols: this.symbols, imports: this.imports, references: this.references };
  }
}

/** Visits a node and all of its named descendants, depth first. `visit` returns false to skip a subtree. */
export function walk(node: Node, visit: (node: Node) => boolean | void) {
  if (visit(node) === false) return;
  for (const child of named(node)) walk(child, visit);
}
