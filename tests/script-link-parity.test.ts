import { deepStrictEqual } from 'node:assert/strict';
import { test } from 'node:test';
import { buildGraph, type InputFile } from '../src/server/indexing/build-graph.ts';
import { createScriptLinker, type ScriptHeader, type WorkspaceLocator } from '../src/server/indexing/script-link.ts';
import type { ParsedFile } from '../src/server/indexing/parse-file.ts';
import type { CoverageGap, EdgeBasis, EdgeKind, GraphEdge, GraphNode, SourceSpan } from '../src/server/indexing/types.ts';

// Authored, parser-independent witness. Deliberately emits the same occurrence
// twice to check multiplicity and separates importer from target by a chunk.
const span = (i: number): SourceSpan => ({
  startLine: 1, startColumn: i + 1, endLine: 1, endColumn: i + 2, startOffset: i, endOffset: i + 1,
});
const f = (path: string) => 'file:' + path;
const sym = (path: string, name: string) => 'symbol:' + path + '#' + name;
const node = (path: string, name?: string): GraphNode => name ? {
  id: sym(path, name), kind: 'function', name, path, language: 'typescript',
  exported: name === 'run', exportNames: name === 'run' ? ['run'] : [], span: span(20),
} : {
  id: f(path), kind: 'file', name: path, path, language: 'typescript', exported: false, exportNames: [],
};
function parsed(path: string): ParsedFile {
  return {
    path, fileNode: node(path), symbols: [], exports: new Map(), typeExports: new Set(), imports: new Map(),
    importDeclarations: [], reexports: [], lazyBindings: new Map(), dynamicImports: [],
    computedImports: [], fileUses: [], uses: [],
  };
}
function witness() {
  const a = parsed('alpha.ts'), b = parsed('barrel.ts'), c = parsed('cycle.ts'), t = parsed('target.ts');
  const owner = node(a.path, 'owner'), run = node(t.path, 'run');
  a.symbols.push(owner); t.symbols.push(run); t.exports.set('run', run.id);
  const refs = ['./barrel', 'pkg', './missing', './excluded', 'outside'];
  a.importDeclarations = refs.map((specifier, i) => ({ specifier, span: span(i) }));
  a.imports.set('run', { specifier: './barrel', imported: 'run', span: span(0) });
  a.imports.set('alias', { specifier: 'pkg', imported: 'run', span: span(1) });
  a.imports.set('unknown', { specifier: './barrel', imported: 'unknown', span: span(0) });
  a.dynamicImports.push({ specifier: './target', owner: owner.id, span: span(5), lazy: false });
  a.fileUses.push({ specifier: './target', owner: owner.id, span: span(6), kind: 'requires' });
  a.computedImports.push(span(7));
  for (const [name, i] of [['run', 8], ['run', 8], ['alias', 9], ['unknown', 10], ['owner', 11]] as const) {
    a.uses.push({ kind: 'calls', owner: owner.id, name, span: span(i) });
  }
  b.reexports.push({ exportName: 'run', importedName: 'run', specifier: './target', span: span(0), typeOnly: false });
  b.reexports.push({ exportName: '*', importedName: '*', specifier: './cycle', span: span(1), typeOnly: false });
  c.reexports.push({ exportName: '*', importedName: '*', specifier: './barrel', span: span(0), typeOnly: false });
  const scripts = [a, b, c, t];
  const paths = scripts.map(p => p.path);
  const revisionPaths = [...paths, 'excluded.ts'];
  const calls: string[] = [];
  const workspace: WorkspaceLocator = {
    locate(from, specifier) { calls.push(from + ':' + specifier); return specifier === 'pkg' ? ['target'] : []; },
  };
  const edge = (kind: EdgeKind, source: string, target: string, path: string, i: number, basis: EdgeBasis = 'syntax'): GraphEdge =>
    ({ kind, source, target, path, span: span(i), basis });
  // Expected values are explicit stock semantics, not output of either linker.
  const edges: GraphEdge[] = [
    edge('imports', a.fileNode.id, b.fileNode.id, a.path, 0),
    edge('imports', a.fileNode.id, t.fileNode.id, a.path, 1),
    edge('imports', owner.id, t.fileNode.id, a.path, 5),
    edge('requires', owner.id, t.fileNode.id, a.path, 6, 'file'),
    edge('calls', owner.id, run.id, a.path, 8),
    edge('calls', owner.id, run.id, a.path, 8),
    edge('calls', owner.id, run.id, a.path, 9),
    edge('calls', owner.id, b.fileNode.id, a.path, 10, 'file'),
    edge('calls', owner.id, owner.id, a.path, 11),
    edge('reexports', b.fileNode.id, run.id, b.path, 0),
    edge('reexports', b.fileNode.id, c.fileNode.id, b.path, 1, 'file'),
    edge('reexports', c.fileNode.id, b.fileNode.id, c.path, 0, 'file'),
  ];
  const gaps: CoverageGap[] = [
    { kind: 'unresolved-module', path: a.path, specifier: './missing', span: span(2), detail: 'Module could not be found in the revision' },
    { kind: 'out-of-scope', path: a.path, specifier: './excluded', span: span(3), detail: 'Module exists in the revision but outside the indexed scope' },
    { kind: 'external-module', path: a.path, specifier: 'outside', span: span(4), detail: 'Package or aliased module is not part of the indexed sources' },
    { kind: 'dynamic-import', path: a.path, span: span(7), detail: 'Dynamic import target is not a string literal' },
    { kind: 'unresolved-export', path: a.path, specifier: './barrel', span: span(10), detail: 'Module has no export named unknown in the indexed scope' },
  ];
  const nodes = [a.fileNode, owner, b.fileNode, c.fileNode, t.fileNode, run];
  const files: InputFile[] = [...scripts].reverse().map(p => ({ path: p.path, parsed: { kind: 'script', parsed: p } }));
  return { scripts, paths, revisionPaths, workspace, calls, files, expected: { nodes, edges, gaps } };
}

test('facade preserves exact ordered graph, workspace cache, cyclic barrels and duplicate occurrences', () => {
  const x = witness();
  deepStrictEqual(buildGraph(x.files, x.revisionPaths, x.workspace), x.expected);
  deepStrictEqual(x.calls, ['alpha.ts:pkg', 'alpha.ts:outside']);
});

test('single-file linker works with only revision-wide headers across independent file batches', () => {
  for (const size of [1, 2, 4]) {
    const x = witness(), headers = new Map<string, ScriptHeader>();
    for (const p of x.scripts) headers.set(p.path, { exports: new Map(p.exports), typeExports: new Set(p.typeExports), reexports: p.reexports.map(r => ({ ...r })) });
    const edges: GraphEdge[] = [], gaps: CoverageGap[] = [];
    const link = createScriptLinker(new Set(x.revisionPaths), new Set(x.paths), headers, {
      addEdge: (kind, source, target, path, span, basis = 'syntax') => { edges.push({ kind, source, target, path, span, basis }); },
      addGap: gap => { gaps.push(gap); },
    }, x.workspace);
    for (let i = 0; i < x.scripts.length; i += size) {
      for (const p of x.scripts.slice(i, i + size)) link.linkScriptFile(p);
    }
    deepStrictEqual({ edges, gaps }, { edges: x.expected.edges, gaps: x.expected.gaps });
    deepStrictEqual(x.calls, ['alpha.ts:pkg', 'alpha.ts:outside']);
  }
});
