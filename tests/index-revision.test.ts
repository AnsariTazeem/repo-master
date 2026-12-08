import { deepStrictEqual, strictEqual } from 'node:assert/strict';
import { rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { indexRevision, readChangedPaths } from '../src/server/indexing/index-revision.ts';
import { openStore } from '../src/server/store/store.ts';
import { createRevision } from './git-fixture.ts';

const fixture = {
  'web/Page.tsx': "import Card from './Card';\nexport const Page = () => <Card />;\n",
  'web/Card.tsx': "import { fmt } from '../lib/format';\nexport default function Card() { return <b>{fmt(1)}</b>; }\n",
  'web/missing.ts': "import './nowhere';\nexport const x = 1;\n",
  'lib/format.ts': 'export const fmt = (n: number) => String(n);\n',
  'docs/guide.md': '# Guide\n',
  'service/main.rb': 'puts 1\n',
  'service/util.ts': 'export const util = 1;\n',
};

test('indexes the scope around a commit from Git objects and reports coverage', async (context) => {
  const revision = createRevision(fixture);
  context.after(revision.remove);
  writeFileSync(join(revision.dir, 'web/Card.tsx'), 'export default function Other() {}\n');
  const store = openStore(':memory:', []);
  context.after(() => store.close());

  const options = { graph: store.graph, repositoryPath: revision.dir, repository: 'acme/app', commit: revision.commit, changedPaths: ['web/Card.tsx'], fileBudget: 3 };
  const first = await indexRevision(options);
  strictEqual(first.created, true);
  const { coverage } = first.snapshot;
  deepStrictEqual(coverage.directories, ['web']);
  strictEqual(coverage.fileCount, 3);
  strictEqual(coverage.omittedFiles, 4);
  strictEqual(coverage.outOfScopeCount, 1);
  strictEqual(coverage.unresolvedCount, 1);

  const gaps = store.graph.readGaps(options);
  deepStrictEqual(gaps.map((gap) => `${gap.kind}:${gap.path}:${gap.specifier}`).sort(), [
    'budget::undefined',
    'out-of-scope:web/Card.tsx:../lib/format',
    'unresolved-module:web/missing.ts:./nowhere',
  ]);
  const slice = store.graph.readSlice({ ...options, seeds: ['symbol:web/Page.tsx#Page'], direction: 'outbound', maxDepth: 1 });
  deepStrictEqual(slice.edges.map((edge) => `${edge.kind}>${edge.target}`), ['renders>symbol:web/Card.tsx#Card']);
  strictEqual(store.graph.readNodes(options, { path: 'web/Card.tsx' }).length, 2);
  rmSync(join(revision.dir, 'web/Card.tsx'));

  const again = await indexRevision(options);
  strictEqual(again.created, false);
  strictEqual(again.snapshot.id, first.snapshot.id);
});

test('records file-level nodes for other languages and the budget as a gap', async (context) => {
  const revision = createRevision(fixture);
  context.after(revision.remove);
  const store = openStore(':memory:', []);
  context.after(() => store.close());

  const options = { graph: store.graph, repositoryPath: revision.dir, repository: 'acme/app', commit: revision.commit, changedPaths: ['service/util.ts'], fileBudget: 2 };
  const { snapshot } = await indexRevision(options);
  strictEqual(snapshot.coverage.fileCount, 2);
  strictEqual(snapshot.coverage.omittedFiles > 0, true);
  strictEqual(store.graph.readGaps(options, { kind: 'budget' }).length, 1);
  const ruby = store.graph.readNodes(options, { path: 'service/main.rb' });
  deepStrictEqual(ruby.map((node) => [node.kind, node.language]), [['file', 'rb']]);
});

test('indexes Go and Python sources within the file budget', async (context) => {
  const revision = createRevision({
    'svc/a.go': 'package svc\n\nfunc A() { B() }\n',
    'svc/b.go': 'package svc\n\nfunc B() {}\n',
    'svc/c.go': 'package svc\n\nfunc C() {}\n',
    'tools/run.py': 'def run():\n    pass\n',
  });
  context.after(revision.remove);
  const store = openStore(':memory:', []);
  context.after(() => store.close());

  const options = { graph: store.graph, repositoryPath: revision.dir, repository: 'acme/app', commit: revision.commit, changedPaths: ['svc/a.go', 'tools/run.py'], fileBudget: 3 };
  const { snapshot } = await indexRevision(options);
  strictEqual(snapshot.coverage.fileCount, 3);
  strictEqual(snapshot.coverage.sourceFileCount, 3);
  strictEqual(snapshot.coverage.omittedFiles, 1);
  deepStrictEqual(store.graph.readNodes(options, { path: 'svc/a.go' }).map((node) => [node.id, node.language]), [['file:svc/a.go', 'go'], ['symbol:svc/a.go#A', 'go']]);
  deepStrictEqual(store.graph.readNodes(options, { path: 'tools/run.py' }).map((node) => node.language), ['python', 'python']);
  const slice = store.graph.readSlice({ ...options, seeds: ['symbol:svc/a.go#A'], direction: 'outbound', maxDepth: 1 });
  deepStrictEqual(slice.edges.map((edge) => `${edge.kind}>${edge.target}`), ['calls>symbol:svc/b.go#B']);
});

test('derives changed paths from the first parent diff', async (context) => {
  const revision = createRevision({ 'a.ts': 'export const a = 1;\n' });
  context.after(revision.remove);
  deepStrictEqual(await readChangedPaths(revision.dir, 'acme/app', revision.commit), ['a.ts']);
  writeFileSync(join(revision.dir, 'b.ts'), 'export const b = 1;\n');
  revision.git('add', '-A');
  revision.git('commit', '-q', '-m', 'second');
  const head = revision.git('rev-parse', 'HEAD').trim();
  deepStrictEqual(await readChangedPaths(revision.dir, 'acme/app', head), ['b.ts']);
});
