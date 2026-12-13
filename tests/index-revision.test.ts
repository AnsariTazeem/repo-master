import { deepStrictEqual, ok, strictEqual } from 'node:assert/strict';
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

test('indexes the changed files and the files that import them, from Git objects', async (context) => {
  const revision = createRevision(fixture);
  context.after(revision.remove);
  writeFileSync(join(revision.dir, 'web/Card.tsx'), 'export default function Other() {}\n');
  const store = openStore(':memory:', []);
  context.after(() => store.close());

  const options = { graph: store.graph, repositoryPath: revision.dir, repository: 'acme/app', commit: revision.commit, changedPaths: ['web/Card.tsx'] };
  const first = await indexRevision(options);
  strictEqual(first.created, true);
  const { coverage } = first.snapshot;
  deepStrictEqual(coverage.directories, ['web']);
  strictEqual(coverage.fileCount, 2);
  strictEqual(coverage.omittedFiles, 0);
  strictEqual(coverage.outOfScopeCount, 1);
  deepStrictEqual(coverage.search, { checked: 1, bytes: Buffer.byteLength(fixture['web/Page.tsx']), unchecked: 0, notDownloaded: 0 });

  const gaps = store.graph.readGaps(options);
  deepStrictEqual(gaps.map((gap) => `${gap.kind}:${gap.path}:${gap.specifier}`), ['out-of-scope:web/Card.tsx:../lib/format']);
  const slice = store.graph.readSlice({ ...options, seeds: ['symbol:web/Page.tsx#Page'], direction: 'outbound', maxDepth: 1 });
  deepStrictEqual(slice.edges.map((edge) => `${edge.kind}>${edge.target}`), ['renders>symbol:web/Card.tsx#Card']);
  strictEqual(store.graph.readNodes(options, { path: 'web/Card.tsx' }).length, 2);
  rmSync(join(revision.dir, 'web/Card.tsx'));

  const again = await indexRevision(options);
  strictEqual(again.created, false);
  strictEqual(again.snapshot.id, first.snapshot.id);

  // Another merge that shares the revision but changes other files rebuilds the snapshot to cover both.
  const wider = await indexRevision({ ...options, changedPaths: ['lib/format.ts'] });
  strictEqual(wider.created, true);
  deepStrictEqual(store.graph.readScope(options), ['lib/format.ts', 'web/Card.tsx']);
  strictEqual(store.graph.readNodes(options, { path: 'lib/format.ts' }).length, 2);
  strictEqual(store.graph.readNodes(options, { path: 'web/Page.tsx' }).length, 2);
});

test('leaves files of languages that are not indexed out of the snapshot', async (context) => {
  const revision = createRevision(fixture);
  context.after(revision.remove);
  const store = openStore(':memory:', []);
  context.after(() => store.close());

  const options = { graph: store.graph, repositoryPath: revision.dir, repository: 'acme/app', commit: revision.commit, changedPaths: ['service/util.ts', 'service/main.rb'] };
  const { snapshot } = await indexRevision(options);
  strictEqual(snapshot.coverage.fileCount, 1);
  deepStrictEqual(store.graph.readNodes(options, { path: 'service/main.rb' }), []);
});

test('files that import the changes beyond the candidate limit are named with the reason', async (context) => {
  const importer = (n: number) => `import { fmt } from '../lib/format';\nexport const v${n} = fmt(${n});\n`;
  const revision = createRevision({ 'lib/format.ts': fixture['lib/format.ts'], 'a/one.ts': importer(1), 'b/two.ts': importer(2), 'c/three.ts': importer(3) });
  context.after(revision.remove);
  const store = openStore(':memory:', []);
  context.after(() => store.close());

  const options = { graph: store.graph, repositoryPath: revision.dir, repository: 'acme/app', commit: revision.commit, changedPaths: ['lib/format.ts'], budgets: { maxCandidates: 1 } };
  const { snapshot } = await indexRevision(options);
  deepStrictEqual(snapshot.coverage.search, { checked: 1, bytes: Buffer.byteLength(importer(1)), unchecked: 2, notDownloaded: 0 });
  const budget = store.graph.readGaps(options, { kind: 'budget' });
  deepStrictEqual(budget.map((gap) => gap.path), ['b/two.ts', 'c/three.ts']);
  ok(budget[0].detail.includes('limit of 1 files read for dependents'), budget[0].detail);

  const bytes = await indexRevision({ ...options, repository: 'acme/bytes', budgets: { maxBytes: 10 } });
  strictEqual(bytes.snapshot.coverage.search?.unchecked, 3);
  ok(store.graph.readGaps({ ...options, repository: 'acme/bytes' }, { kind: 'budget' })[0].detail.includes('MiB read for dependents'));
});

test('indexes Go and Python sources with the files of the changed Go package', async (context) => {
  const revision = createRevision({
    'svc/a.go': 'package svc\n\nfunc A() { B() }\n',
    'svc/b.go': 'package svc\n\nfunc B() {}\n',
    'svc/c.go': 'package svc\n\nfunc C() {}\n',
    'tools/run.py': 'def run():\n    pass\n',
  });
  context.after(revision.remove);
  const store = openStore(':memory:', []);
  context.after(() => store.close());

  const options = { graph: store.graph, repositoryPath: revision.dir, repository: 'acme/app', commit: revision.commit, changedPaths: ['svc/a.go', 'tools/run.py'] };
  const { snapshot } = await indexRevision(options);
  strictEqual(snapshot.coverage.fileCount, 4);
  strictEqual(snapshot.coverage.sourceFileCount, 4);
  strictEqual(snapshot.coverage.omittedFiles, 0);
  deepStrictEqual(store.graph.readNodes(options, { path: 'svc/a.go' }).map((node) => [node.id, node.language]), [['file:svc/a.go', 'go'], ['symbol:svc/a.go#A', 'go']]);
  deepStrictEqual(store.graph.readNodes(options, { path: 'tools/run.py' }).map((node) => node.language), ['python', 'python']);
  const slice = store.graph.readSlice({ ...options, seeds: ['symbol:svc/a.go#A'], direction: 'outbound', maxDepth: 1 });
  deepStrictEqual(slice.edges.map((edge) => `${edge.kind}>${edge.target}`), ['calls>symbol:svc/b.go#B']);
});

test('derives changed paths from the first parent diff', async (context) => {
  const revision = createRevision({ 'a.ts': 'export const a = 1;\n' });
  context.after(revision.remove);
  deepStrictEqual(await readChangedPaths(revision.dir, revision.commit), ['a.ts']);
  writeFileSync(join(revision.dir, 'b.ts'), 'export const b = 1;\n');
  revision.git('add', '-A');
  revision.git('commit', '-q', '-m', 'second');
  const head = revision.git('rev-parse', 'HEAD').trim();
  deepStrictEqual(await readChangedPaths(revision.dir, head), ['b.ts']);
});

test('expanding a revision preserves previously indexed dependents when the candidate budget is full', async (context) => {
  const revision = createRevision({
    'module-a.ts': 'export const a = 1;',
    'module-b.ts': 'export const b = 2;',
    'z-user.ts': "import { a } from './module-a'; export const z = a;",
    'a-user.ts': "import { b } from './module-b'; export const x = b;",
  });
  context.after(revision.remove);
  const store = openStore(':memory:', []);
  context.after(() => store.close());
  const options = { graph: store.graph, repositoryPath: revision.dir, repository: 'acme/app', commit: revision.commit, budgets: { maxCandidates: 1 } };
  await indexRevision({ ...options, changedPaths: ['module-a.ts'] });
  await indexRevision({ ...options, changedPaths: ['module-b.ts'] });
  deepStrictEqual(store.graph.readImporters(options, ['module-a.ts']), ['z-user.ts']);
  deepStrictEqual(store.graph.readScope(options), ['module-a.ts', 'module-b.ts']);
  ok(store.graph.readGaps(options, { kind: 'budget', path: 'a-user.ts' }).length > 0);
});
