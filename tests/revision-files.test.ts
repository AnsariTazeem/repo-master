import { deepStrictEqual, strictEqual } from 'node:assert/strict';
import { rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { createRevision } from './git-fixture.ts';
import { listRevisionFiles, readRevisionBlobs, selectScope } from '../src/server/indexing/revision-files.ts';

test('reads files from the commit and not from the working tree', async (context) => {
  const revision = createRevision({ 'src/a.ts': 'export const a = 1;\n', 'src/blob.bin': Buffer.from([0xff, 0xfe, 0x00]) });
  context.after(revision.remove);
  writeFileSync(join(revision.dir, 'src/a.ts'), 'export const changed = 2;\n');
  rmSync(join(revision.dir, 'src/blob.bin'));

  deepStrictEqual(await listRevisionFiles(revision.dir, revision.commit), ['src/a.ts', 'src/blob.bin']);
  const blobs = await readRevisionBlobs(revision.dir, revision.commit, ['src/a.ts', 'src/blob.bin', 'src/none.ts']);
  deepStrictEqual(blobs, [
    { path: 'src/a.ts', text: 'export const a = 1;\n' },
    { path: 'src/blob.bin', skipped: 'binary' },
    { path: 'src/none.ts', skipped: 'missing' },
  ]);
});

test('scope covers changed files, siblings, then nearby directories within the budget', () => {
  const paths = [
    'app/views/room/hooks/useOpen.ts',
    'app/views/room/hooks/other.ts',
    'app/views/room/Route.tsx',
    'app/views/room/providers/Provider.tsx',
    'app/views/admin/Admin.tsx',
    'README.md',
  ];
  const scope = selectScope(paths, ['app/views/room/hooks/useOpen.ts', 'README.md'], 100);
  deepStrictEqual(scope.directories, ['app/views/room/hooks']);
  deepStrictEqual(scope.files, [
    'app/views/room/hooks/useOpen.ts',
    'app/views/room/hooks/other.ts',
    'app/views/room/Route.tsx',
    'app/views/room/providers/Provider.tsx',
    'app/views/admin/Admin.tsx',
  ]);
  const limited = selectScope(paths, ['app/views/room/hooks/useOpen.ts'], 3);
  strictEqual(limited.files.length, 3);
  strictEqual(limited.omitted, 2);
});
