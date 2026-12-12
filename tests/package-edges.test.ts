import { deepStrictEqual, strictEqual } from 'node:assert/strict';
import { test } from 'node:test';
import { createResolver, importSpecifiers, packageEdges, type WorkspacePackage } from '../src/server/packages/index.ts';

const pkg = (path: string, name: string): WorkspacePackage => ({ path, name, kind: 'npm', manifest: '' });
const packages = [pkg('packages/core', '@acme/core'), pkg('packages/ui', '@acme/ui'), pkg('apps/web', 'web'), pkg('libs/shared', 'shared')];

test('imports are found for the supported languages', () => {
  deepStrictEqual(
    importSpecifiers('a.ts', `import x from '@acme/core';\nexport { y } from "./y";\nconst z = require('shared/util');\nawait import('@acme/ui/button');`),
    ['@acme/core', './y', 'shared/util', '@acme/ui/button'],
  );
  deepStrictEqual(importSpecifiers('a.go', 'import (\n\t"fmt"\n\tlib "example.test/lib/x"\n)'), ['fmt', 'example.test/lib/x']);
  deepStrictEqual(importSpecifiers('a.py', 'from pkg_a.mod import f\nimport os'), ['pkg_a.mod', 'os']);
  deepStrictEqual(importSpecifiers('a.rs', 'use core_lib::thing;'), ['core_lib::']);
});

test('package names, subpaths and relative imports resolve to packages', () => {
  const resolver = createResolver(packages);
  strictEqual(resolver.resolve('apps/web/src/a.ts', '@acme/core')?.path, 'packages/core');
  strictEqual(resolver.resolve('apps/web/src/a.ts', '@acme/ui/button')?.path, 'packages/ui');
  strictEqual(resolver.resolve('apps/web/src/a.ts', '@acme/other'), undefined);
  strictEqual(resolver.resolve('apps/web/src/a.ts', '../../../libs/shared/src/b')?.path, 'libs/shared');
  strictEqual(resolver.resolve('apps/web/src/a.ts', './local'), undefined);
  strictEqual(resolver.resolve('apps/web/src/a.ts', 'react'), undefined);
});

test('tsconfig paths and project references create edges', () => {
  const tsconfig = `{
    // comments are allowed
    "compilerOptions": { "baseUrl": ".", "paths": { "@shared/*": ["libs/shared/src/*"], "~core": ["packages/core/src/index.ts"] } },
    "references": [{ "path": "./packages/ui" }]
  }`;
  const resolver = createResolver(packages, [{ directory: '', text: tsconfig }]);
  strictEqual(resolver.resolve('apps/web/a.ts', '@shared/util/x')?.path, 'libs/shared');
  strictEqual(resolver.resolve('apps/web/a.ts', '~core')?.path, 'packages/core');

  const withRefs = createResolver(packages, [{ directory: 'apps/web', text: '{"references":[{"path":"../../packages/ui"}]}' }]);
  deepStrictEqual(withRefs.references('apps/web'), ['packages/ui']);
  deepStrictEqual(
    packageEdges(
      [
        { path: 'apps/web/a.ts', text: "import '@acme/core'; import '@acme/core/x'; import 'react';" },
        { path: 'apps/web/b.ts', text: "import '../../packages/ui/index'" },
        { path: 'packages/core/c.ts', text: "import './d'" },
      ],
      withRefs,
    ),
    [
      { from: 'apps/web', to: 'packages/core', weight: 2 },
      { from: 'apps/web', to: 'packages/ui', weight: 1 },
    ],
  );
});
