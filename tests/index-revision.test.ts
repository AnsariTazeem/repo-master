import { deepStrictEqual, strictEqual } from 'node:assert/strict';
import { rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { indexRevision, readChangedPaths } from '../src/server/graph/index-revision.ts';
import { openStore } from '../src/server/store/store.ts';
import { createRevision } from './git-fixture.ts';

const fixture = {
  'web/Page.tsx': "import Card from './Card';\nexport const Page = () => <Card />;\n",
  'web/Card.tsx': "import { fmt } from '../lib/format';\nexport default function Card() { return <b>{fmt(1)}</b>; }\n",
  'web/missing.ts': "import './nowhere';\nexport const x = 1;\n",
  'lib/format.ts': 'export const fmt = (n: number) => String(n);\n',
  'docs/guide.md': '# Guide\n',
  'service/main.py': 'print(1)\n',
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
  const python = store.graph.readNodes(options, { path: 'service/main.py' });
  deepStrictEqual(python.map((node) => [node.kind, node.language]), [['file', 'py']]);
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
