import { deepStrictEqual, strictEqual } from 'node:assert/strict';
import { rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { createRevision } from './git-fixture.ts';
import { listRevisionFiles, readRevisionBlobs } from '../src/server/indexing/revision-files.ts';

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
