import { deepStrictEqual, equal, ok } from 'node:assert/strict';
import { test } from 'node:test';
import { linkAdapterFiles, type AdapterSource } from '../src/server/indexing/adapter-graph.ts';
import { createFileNode } from '../src/server/indexing/parse-file.ts';
import { goAdapter } from '../src/server/indexing/languages/go.ts';
import { javaAdapter } from '../src/server/indexing/languages/java.ts';
import { pythonAdapter } from '../src/server/indexing/languages/python.ts';
import { rustAdapter } from '../src/server/indexing/languages/rust.ts';
import type { LanguageAdapter, RevisionContext } from '../src/server/indexing/languages/adapter.ts';
import type { CoverageGap, SourceSpan } from '../src/server/indexing/types.ts';

const span = (line: number): SourceSpan => ({ startLine: line, startColumn: 1, endLine: line, endColumn: 4, startOffset: line * 5, endOffset: line * 5 + 3 });

function source(path: string, adapter: LanguageAdapter, specifiers: string[] = [], line = 1, provider = false): AdapterSource {
  const symbols = provider ? [{ name: 'Run', kind: 'function' as const, exported: true, span: span(line) }] : [];
  return {
    path, adapter, fileNode: createFileNode(path, true, adapter.id),
    parsed: {
      unit: path, symbols, imports: specifiers.map((specifier, i) => ({
        specifier,
        names: i === 0 ? [{ name: 'Run', local: 'Run' }] : [], span: span(line + i)
      })),
      references: provider ? [] : [{ kind: 'call', name: 'Run', owner: -1, span: span(line + 10) }]
    },
    nodes: symbols.map(symbol => ({
      id: 'symbol:' + path + '#Run', kind: symbol.kind, name: symbol.name, path,
      language: adapter.id, exported: true, exportNames: ['Run'], span: symbol.span
    }))
  };
}

function link(sources: AdapterSource[], context: RevisionContext) {
  const edges: unknown[][] = [], gaps: CoverageGap[] = [];
  linkAdapterFiles(sources, context, { addEdge: (...edge) => edges.push(edge), addGap: gap => gaps.push(gap) });
  return { edges, gaps };
}

const hasImport = (facts: ReturnType<typeof link>, from: string, to: string) => facts.edges.some(edge => edge[0] === 'imports' && edge[1] === 'file:' + from && edge[2] === 'file:' + to);
function counted(base: LanguageAdapter) {
  const { locate, locateInRevision, ...core } = base;
  ok(locateInRevision);
  let revisionCalls = 0, fileCalls = 0;
  const revision: LanguageAdapter = {
    ...core,
    locateInRevision(specifier, context) {
      revisionCalls++;
      return locateInRevision(specifier, context);
    },
  };
  // Independent legacy oracle: call the same pure location function through
  // the original importer-sensitive cache path.
  const file: LanguageAdapter = {
    ...core,
    locate(_from, specifier, context) {
      fileCalls++;
      return locateInRevision(specifier, context);
    },
  };
  return { revision, file, counts: () => [revisionCalls, fileCalls] };
}

test('Go and Java revision location reuse preserves ordered edges, source spans and all misses', () => {
  const go = counted(goAdapter), java = counted(javaAdapter);
  const sources = [
    source('cmd/a.go', go.revision, ['example.com/app/pkg', 'example.com/app/absent', 'example.com/app/held'], 1),
    source('cmd/b.go', go.revision, ['example.com/app/pkg', 'example.com/app/absent', 'example.com/app/held'], 20),
    source('pkg/run.go', go.revision, [], 40, true),
    source('src/A.java', java.revision, ['org.shared', 'org.absent', 'org.held'], 3),
    source('src/B.java', java.revision, ['org.shared', 'org.absent', 'org.held'], 30),
    source('src/org/shared/Run.java', java.revision, [], 50, true),
  ];
  const context = { revisionPaths: new Set([...sources.map(s => s.path), 'held/missing.go', 'src/org/held/Missing.java']), scope: new Set(sources.map(s => s.path)) };
  const legacy = sources.map(s => ({ ...s, adapter: s.adapter === go.revision ? go.file : java.file }));
  const before = link(legacy, context), after = link(sources, context);
  deepStrictEqual(after, before);
  deepStrictEqual(go.counts(), [3, 6]);
  deepStrictEqual(java.counts(), [3, 6]);
  for (const from of ['cmd/a.go', 'cmd/b.go'])
    ok(hasImport(after, from, 'pkg/run.go'));
  for (const from of ['src/A.java', 'src/B.java'])
    ok(hasImport(after, from, 'src/org/shared/Run.java'));
  equal(after.gaps.filter(g => g.kind === 'out-of-scope').length, 4);
  equal(after.gaps.filter(g => g.kind === 'external-module').length, 4);
  // Reuse the *same* context and Set objects after the first call; no memo
  // may escape a single link invocation, even for the same adapter instance.
  context.scope.delete('pkg/run.go');
  context.scope.delete('src/org/shared/Run.java');
  const held = link(sources, context);
  equal(held.gaps.filter(g => g.kind === 'out-of-scope').length, 8);
  ok(!hasImport(held, 'cmd/a.go', 'pkg/run.go'));
  ok(!hasImport(held, 'src/A.java', 'src/org/shared/Run.java'));
  context.scope.add('pkg/run.go');
  context.scope.add('src/org/shared/Run.java');
  deepStrictEqual(link(sources, context), after);
  deepStrictEqual(go.counts(), [9, 6]);
  deepStrictEqual(java.counts(), [9, 6]);
});

test('Python and Rust relative imports never reuse another importer location', () => {
  const sources = [];
  const extra: string[] = [];
  for (const area of ['a', 'b']) {
    sources.push(source(area + '/main.py', pythonAdapter, ['.util']), source(area + '/util.py', pythonAdapter, [], 2, true));
    sources.push(source(area + '/src/main.rs', rustAdapter, ['crate::util']), source(area + '/src/util.rs', rustAdapter, [], 2, true));
    extra.push(area + '/src/lib.rs');
  }
  const context = { revisionPaths: new Set([...sources.map(s => s.path), ...extra]), scope: new Set(sources.map(s => s.path)) };
  const facts = link(sources, context);
  for (const area of ['a', 'b']) {
    ok(hasImport(facts, area + '/main.py', area + '/util.py'));
    ok(hasImport(facts, area + '/src/main.rs', area + '/src/util.rs'));
    const other = area === 'a' ? 'b' : 'a';
    ok(!hasImport(facts, area + '/main.py', other + '/util.py'));
    ok(!hasImport(facts, area + '/src/main.rs', other + '/src/util.rs'));
  }
});

test('same adapter id does not make distinct resolver instances share a memo', () => {
  const { locate, locateInRevision, ...core } = goAdapter;
  const make = (path: string): LanguageAdapter => ({ ...core, id: 'identity-test', locateInRevision: () => ({ state: 'resolved', paths: [path], package: true }) });
  const one = make('one/provider.go'), two = make('two/provider.go');
  const sources = [
    source('one/use.go', one, ['same']), source('one/provider.go', one, [], 1, true),
    source('two/use.go', two, ['same']), source('two/provider.go', two, [], 1, true),
  ];
  const paths = new Set(sources.map(s => s.path)), facts = link(sources, { revisionPaths: paths, scope: paths });
  ok(hasImport(facts, 'one/use.go', 'one/provider.go'));
  ok(hasImport(facts, 'two/use.go', 'two/provider.go'));
  ok(!hasImport(facts, 'two/use.go', 'one/provider.go'));
});
