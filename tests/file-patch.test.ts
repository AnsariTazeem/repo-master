import { fixtureCatalog, fixtureGitRoot } from './support/repository-fixtures.ts';
import { deepStrictEqual, strictEqual } from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createApp } from '../src/server/app.ts';
import { parseHunks } from '../src/server/merges/file-patch.ts';
import { type RepositoryRecord } from '../src/server/repositories/catalog.ts';
import { localRepositoryPath } from '../src/server/merges/inventory.ts';

const numbered = (count: number, edits: Record<number, string> = {}) =>
  Array.from({ length: count }, (_, index) => edits[index + 1] ?? `line ${index + 1}`).join('\n') + '\n';

function createFixture() {
  const gitRoot = mkdtempSync(join(tmpdir(), 'repo-master-patch-'));
  const repository = join(gitRoot, 'acme', 'widgets.git');
  mkdirSync(repository, { recursive: true });
  const git = (...args: string[]) => execFileSync('git', ['-C', repository, ...args], { encoding: 'utf8', env: { ...process.env, GIT_CONFIG_COUNT: '0' } }).trim();
  const write = (name: string, content: string | Buffer) => writeFileSync(join(repository, name), content);

  git('init', '--quiet');
  git('config', 'user.name', 'Repo Master fixture');
  git('config', 'user.email', 'fixture@users.noreply.github.com');
  git('config', 'commit.gpgsign', 'false');
  write('modified.txt', numbered(20));
  write('deleted.txt', 'one\ntwo\n');
  write('binary.bin', Buffer.from([0, 1, 2, 3]));
  write('missing.txt', 'before\n');
  write('big.txt', 'small\n');
  git('add', '--all');
  git('commit', '--quiet', '-m', 'Before merge');
  const before = git('rev-parse', 'HEAD');

  write('modified.txt', numbered(20, { 3: 'changed 3', 18: 'changed 18' }));
  write('added.txt', 'fresh\nfile');
  unlinkSync(join(repository, 'deleted.txt'));
  write('binary.bin', Buffer.from([0, 9, 9, 9, 9]));
  write('missing.txt', 'after the merge\n');
  write('big.txt', numbered(2000));
  git('add', '--all');
  git('commit', '--quiet', '-m', 'Landed merge');
  const landed = git('rev-parse', 'HEAD');
  const catalog: RepositoryRecord[] = [
    {
      owner: 'acme',
      name: 'widgets',
      defaultBranch: 'main',
      merges: [{ number: 7, url: 'https://github.com/acme/widgets/pull/7', before, landed }],
    },
  ];
  const blobPath = (revision: string, path: string) => {
    const id = git('rev-parse', `${revision}:${path}`);
    return join(repository, '.git', 'objects', id.slice(0, 2), id.slice(2));
  };
  return { gitRoot, catalog, before, landed, blobPath };
}

const endpoint = (path: string) => `/api/repositories/acme/widgets/merges/7/files?path=${encodeURIComponent(path)}`;

test('returns numbered hunks for modified, added and deleted files', async (context) => {
  const { gitRoot, catalog } = createFixture();
  const app = createApp({ gitRoot, catalog });
  context.after(async () => {
    await app.close();
    rmSync(gitRoot, { recursive: true, force: true });
  });

  const modified = (await app.inject(endpoint('modified.txt'))).json();
  strictEqual(modified.state, 'available');
  strictEqual(modified.status, 'M');
  strictEqual(modified.path, 'modified.txt');
  strictEqual(modified.hunks.length, 2);
  deepStrictEqual(
    modified.hunks[0].lines.map((line: { kind: string; oldLine: number | null; newLine: number | null }) => [
      line.kind,
      line.oldLine,
      line.newLine,
    ]),
    [
      ['context', 1, 1], ['context', 2, 2], ['remove', 3, null], ['add', null, 3],
      ['context', 4, 4], ['context', 5, 5], ['context', 6, 6],
    ],
  );
  strictEqual(modified.hunks[1].oldStart, 15);

  const added = (await app.inject(endpoint('added.txt'))).json();
  strictEqual(added.status, 'A');
  strictEqual(added.hunks[0].lines[1].newLine, 2);
  strictEqual(added.hunks[0].lines[1].noNewline, true);
  strictEqual(added.hunks[0].lines[1].oldLine, null);

  const deleted = (await app.inject(endpoint('deleted.txt'))).json();
  strictEqual(deleted.status, 'D');
  deepStrictEqual(
    deleted.hunks[0].lines.map((line: { kind: string; oldLine: number | null; newLine: number | null }) => [
      line.kind,
      line.oldLine,
      line.newLine,
    ]),
    [['remove', 1, null], ['remove', 2, null]],
  );
});

test('reports binary, missing and oversized patches as file statuses', async (context) => {
  const { gitRoot, catalog, landed, blobPath } = createFixture();
  const app = createApp({ gitRoot, catalog, patchLimit: 4096 });
  context.after(async () => {
    await app.close();
    rmSync(gitRoot, { recursive: true, force: true });
  });

  const binary = await app.inject(endpoint('binary.bin'));
  strictEqual(binary.statusCode, 200);
  strictEqual(binary.json().state, 'binary');
  strictEqual('hunks' in binary.json(), false);
  deepStrictEqual(binary.json().sizes, { before: 4, after: 5 });

  strictEqual((await app.inject(endpoint('big.txt'))).json().state, 'oversized');

  unlinkSync(blobPath(landed, 'missing.txt'));
  const missing = await app.inject(endpoint('missing.txt'));
  strictEqual(missing.statusCode, 200);
  strictEqual(missing.json().state, 'missing');
  strictEqual(missing.json().status, 'M');
});

test('validates the requested path against the merge', async (context) => {
  const { gitRoot, catalog } = createFixture();
  const app = createApp({ gitRoot, catalog });
  const withoutGit = createApp({ catalog });
  context.after(async () => {
    await Promise.all([app.close(), withoutGit.close()]);
    rmSync(gitRoot, { recursive: true, force: true });
  });

  strictEqual((await app.inject('/api/repositories/acme/widgets/merges/7/files')).statusCode, 400);
  strictEqual((await app.inject(endpoint(''))).statusCode, 400);
  for (const path of ['nope.txt', '../modified.txt', 'modified.txt/', '*.txt', ':(top)modified.txt']) {
    strictEqual((await app.inject(endpoint(path))).statusCode, 404, path);
  }
  strictEqual((await app.inject('/api/repositories/acme/widgets/merges/9/files?path=a')).statusCode, 404);
  strictEqual((await withoutGit.inject(endpoint('modified.txt'))).json().state, 'unavailable');
});

test('parses hunk headers without a count', () => {
  const [hunk] = parseHunks('diff --git a/x b/x\n@@ -1 +1 @@ fn\n-a\n+b\n');
  strictEqual(hunk.oldLines, 1);
  strictEqual(hunk.section, 'fn');
  deepStrictEqual(hunk.lines.map((line) => line.kind), ['remove', 'add']);
});

const gitRoot = fixtureGitRoot;
const fixturePresent = existsSync(localRepositoryPath(gitRoot, fixtureCatalog[0]));

test(
  'Rocket.Chat #40991 useOpenRoom.ts hunks match git diff',
  { skip: fixturePresent ? false : 'Rocket.Chat fixture missing; run `npm run fixture:fetch`' },
  async (context) => {
    const app = createApp({ gitRoot, catalog: fixtureCatalog });
    context.after(() => app.close());
    const path = 'apps/meteor/client/views/room/hooks/useOpenRoom.ts';
    const [merge] = fixtureCatalog[0].merges;

    const body = (
      await app.inject(`/api/repositories/RocketChat/Rocket.Chat/merges/40991/files?path=${encodeURIComponent(path)}`)
    ).json();
    strictEqual(body.state, 'available');

    const expected = execFileSync(
      'git',
      ['-C', localRepositoryPath(gitRoot, fixtureCatalog[0]), 'diff', '--no-ext-diff', '--no-textconv', '--unified=3', merge.before, merge.landed, '--', path],
      { encoding: 'utf8', env: { ...process.env, GIT_CONFIG_COUNT: '0' } },
    );
    const lines = expected.split('\n');
    const headers = lines.filter((line) => line.startsWith('@@'));
    strictEqual(body.hunks.length, headers.length);
    body.hunks.forEach((hunk: { oldStart: number; oldLines: number; newStart: number; newLines: number }, index: number) => {
      strictEqual(headers[index].startsWith(`@@ -${hunk.oldStart},${hunk.oldLines} +${hunk.newStart},${hunk.newLines} @@`), true);
    });

    const shown = body.hunks.flatMap((hunk: { lines: { kind: string; text: string; oldLine: number | null; newLine: number | null }[] }) => hunk.lines);
    const marker = { context: ' ', add: '+', remove: '-' } as const;
    const body0 = lines.slice(lines.findIndex((line) => line.startsWith('@@')));
    const expectedLines = body0.filter((line) => !line.startsWith('@@') && /^[ +-]/.test(line));
    deepStrictEqual(shown.map((line: { kind: keyof typeof marker; text: string }) => marker[line.kind] + line.text), expectedLines);
    const added = shown.filter((line: { kind: string }) => line.kind === 'add');
    strictEqual(added.some((line: { text: string }) => /retry/i.test(line.text)), true);
    strictEqual(shown.every((line: { kind: string; oldLine: number | null; newLine: number | null }) => (line.kind === 'add') === (line.oldLine === null) && (line.kind === 'remove') === (line.newLine === null)), true);
  },
);
