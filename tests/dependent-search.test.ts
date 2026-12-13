import { deepStrictEqual, ok, strictEqual } from 'node:assert/strict';
import { test } from 'node:test';
import { byProximity, searchGroups, searchRevision, siblingCandidates } from '../src/server/indexing/dependent-search.ts';
import { buildGraph } from '../src/server/indexing/build-graph.ts';
import { decodeParse, encodeParse, parseSource } from '../src/server/indexing/parse-cache.ts';
import { loadAdapters } from '../src/server/indexing/languages/index.ts';
import { createResolver } from '../src/server/packages/index.ts';
import { openStore } from '../src/server/store/store.ts';
import { createRevision } from './git-fixture.ts';

const resolver = createResolver(
  [{ name: '@acme/core', path: 'packages/core', kind: 'npm' } as never],
  [{ directory: '', text: JSON.stringify({ compilerOptions: { baseUrl: '.', paths: { '@core/*': ['packages/core/src/*'], '@ui': ['packages/core/src/ui/index.ts'] } } }) }],
);

test('package names and path aliases that name a file are found from its path', () => {
  deepStrictEqual(resolver.specifiersFor('packages/core/src/index.ts'), ['@acme/core', '@acme/core/index', '@acme/core/src', '@core/index', '@core/index.ts']);
  deepStrictEqual(resolver.specifiersFor('packages/core/src/ui/index.ts'), ['@acme/core/ui', '@acme/core/ui/index', '@core/ui', '@core/ui/index', '@core/ui/index.ts', '@ui']);
  deepStrictEqual(resolver.specifiersFor('README.md'), []);
  for (const specifier of resolver.specifiersFor('packages/core/src/ui/index.ts')) {
    ok(resolver.locate('apps/web/x.ts', specifier).some((base) => ['packages/core/src/ui/index', 'packages/core/src/ui', 'packages/core/src/ui/index.ts'].includes(base)), specifier);
  }
});

test('a search finds the files that import a module however they name it, and not those that only share a word', async (context) => {
  const revision = createRevision({
    'packages/core/package.json': '{"name":"@acme/core"}\n',
    'packages/core/src/ui/Button.tsx': 'export function Button() { return null; }\n',
    'packages/core/src/ui/index.ts': "export * from './Button';\n",
    'apps/web/relative.tsx': "import { Button } from '../../packages/core/src/ui/Button';\n",
    'apps/web/extension.ts': 'import { Button } from "../../packages/core/src/ui/Button.tsx";\n',
    'apps/web/byName.ts': "import { Button } from '@acme/core/ui/Button';\n",
    'apps/web/byAlias.ts': "import { Button } from '@core/ui/Button';\n",
    'apps/web/unrelated.ts': 'export const ButtonLabel = "Button";\n',
    'apps/web/style.css': "@import './theme';\n",
    'apps/web/theme.scss': 'a { color: red; }\n',
    'svc/util/util.go': 'package util\n\nfunc Run() {}\n',
    'svc/main.go': 'package main\n\nimport "example.com/svc/util"\n\nfunc main() { util.Run() }\n',
    'svc/util/other.go': 'package util\n\nfunc Other() { Run() }\n',
    'py/app/models.py': 'class User:\n    pass\n',
    'py/app/views.py': 'from app.models import User\n',
    'py/app/other.py': 'import modelsx\n',
  });
  context.after(revision.remove);
  const seeds = [{ path: 'packages/core/src/ui/Button.tsx' }, { path: 'svc/util/util.go' }, { path: 'py/app/models.py' }, { path: 'apps/web/theme.scss' }];
  const { paths, notDownloaded } = await searchRevision(revision.dir, revision.commit, searchGroups(seeds, resolver));
  strictEqual(notDownloaded, 0);
  deepStrictEqual([...paths].sort(), [
    'apps/web/byAlias.ts',
    'apps/web/byName.ts',
    'apps/web/extension.ts',
    'apps/web/relative.tsx',
    'apps/web/style.css',
    'packages/core/src/ui/index.ts',
    'py/app/views.py',
    'svc/main.go',
  ]);
  deepStrictEqual(siblingCandidates(seeds, ['svc/util/util.go', 'svc/util/other.go', 'svc/main.go']), ['svc/util/util.go', 'svc/util/other.go']);
});

test('paths nearest the changes come first', () => {
  deepStrictEqual(byProximity(['z/far.ts', 'a/b/near.ts', 'a/other.ts', 'a/b/c/deeper.ts'], ['a/b/changed.ts']), ['a/b/c/deeper.ts', 'a/b/near.ts', 'a/other.ts', 'z/far.ts']);
});

test('a stored parse reads back the same as a fresh one, for TypeScript and for other languages', async (context) => {
  await loadAdapters(['a.py']);
  const sources: Array<[string, string]> = [
    ['web/Card.tsx', "import { fmt } from './fmt';\nimport { lazy } from 'react';\nconst Lazy = lazy(() => import('./Lazy'));\nexport * from './x';\nexport default function Card() { return <b>{fmt(1)}<Lazy /></b>; }\n"],
    ['web/fmt.ts', 'export const fmt = (n: number) => String(n);\n'],
    ['web/Lazy.tsx', 'export default function Lazy() { return null; }\n'],
    ['app/models.py', 'from app.base import Base\n\nclass User(Base):\n    def save(self):\n        self.check()\n'],
    ['app/base.py', 'class Base:\n    def check(self):\n        pass\n'],
  ];
  const paths = sources.map(([path]) => path);
  const stored = sources.map(([path, text]) => ({ path, parsed: decodeParse(path, encodeParse(parseSource(path, text)!)) }));
  ok(stored.every((file) => file.parsed));
  deepStrictEqual(buildGraph(stored, paths), buildGraph(sources.map(([path, text]) => ({ path, text })), paths));
  strictEqual(decodeParse('other/path.ts', encodeParse(parseSource(...sources[0])!)), undefined);
  const store = openStore(':memory:', []);
  context.after(() => store.close());
  store.graph.saveParse('acme/app', 'abc', 'a.ts', Buffer.from('x'));
  strictEqual(store.graph.countParses('acme/app'), 1);
  deepStrictEqual(Buffer.from(store.graph.readParse('acme/app', 'abc', 'a.ts')!), Buffer.from('x'));
  strictEqual(store.graph.readParse('acme/app', 'abc', 'b.ts'), undefined);
  store.removeRepository('acme', 'app');
  strictEqual(store.graph.countParses('acme/app'), 0);
});
