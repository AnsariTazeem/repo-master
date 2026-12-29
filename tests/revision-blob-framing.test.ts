import { deepStrictEqual, equal, ok, rejects, throws } from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { withRepositoryFence } from '../src/server/access/index.ts';
import { missingBlobIds, readGitBlobBatch } from '../src/server/git/index.ts';
import { publicGitConfig, registerLocalGitCheckout } from '../src/server/git/public-fetch-policy.ts';
import { decodeRevisionBlobBatch, maxBlobBytes, readBlobsById, readRevisionBlobs } from '../src/server/indexing/revision-files.ts';

const first = 'a'.repeat(40), second = 'b'.repeat(40), longId = 'c'.repeat(64);
const missingId = 'd'.repeat(40), binaryId = 'e'.repeat(40);
const frame = (id: string, body: string | Buffer) => {
  const bytes = Buffer.isBuffer(body) ? body : Buffer.from(body);
  return Buffer.concat([Buffer.from(`${id} blob ${bytes.length}\n`), bytes, Buffer.from('\n')]);
};
const absent = (id: string) => Buffer.from(`${id} missing\n`);

test('exact ordered blob frames preserve aliases, bodies and existing skip categories', () => {
  const utf8 = '\ufefffirst\nsecond\0line';
  const large = Buffer.alloc(maxBlobBytes + 1, 0x61);
  const binary = Buffer.from([0xff, 0xfe, 0]);
  const files = [
    { path: 'z.ts', id: first }, { path: 'alias.ts', id: first },
    { path: 'empty.ts', id: second }, { path: 'missing.ts', id: missingId },
    { path: 'large.ts', id: longId }, { path: 'binary.ts', id: binaryId },
  ];
  const output = Buffer.concat([frame(first, utf8), frame(first, utf8), frame(second, ''),
    absent(missingId), frame(longId, large), frame(binaryId, binary)]);
  deepStrictEqual(decodeRevisionBlobBatch(output, files), [
    { path: 'z.ts', text: utf8 }, { path: 'alias.ts', text: utf8 },
    { path: 'empty.ts', text: '' }, { path: 'missing.ts', skipped: 'missing' },
    { path: 'large.ts', skipped: 'too-large' }, { path: 'binary.ts', skipped: 'binary' },
  ]);
  deepStrictEqual(decodeRevisionBlobBatch(Buffer.alloc(0), []), []);
  const [atLimit] = decodeRevisionBlobBatch(frame(first, Buffer.alloc(maxBlobBytes, 0x78)), [{ path: 'at-limit.ts', id: first }]);
  equal(atLimit.text?.length, maxBlobBytes);
  equal(atLimit.skipped, undefined);
});

test('a mismatched, malformed, incomplete or extra native frame rejects the entire batch', () => {
  const request = [{ path: 'expected.ts', id: first }];
  const malformed: Array<[string, Buffer]> = [
    ['wrong object', frame(second, 'other')],
    ['wrong missing object', absent(second)],
    ['wrong type', Buffer.from(`${first} tree 1\nx\n`)],
    ['malformed missing marker', Buffer.from(`${first} missing extra\n`)],
    ['negative size', Buffer.from(`${first} blob -1\nx\n`)],
    ['noncanonical size', Buffer.from(`${first} blob 01\nx\n`)],
    ['nondecimal size', Buffer.from(`${first} blob 1e0\nx\n`)],
    ['size whitespace', Buffer.from(`${first} blob 1\r\nx\n`)],
    ['unsafe size', Buffer.from(`${first} blob 9007199254740992\nx\n`)],
    ['truncated final body', Buffer.from(`${first} blob 10\nabc\n`)],
    ['missing body terminator', Buffer.from(`${first} blob 1\nx`)],
    ['wrong body terminator', Buffer.from(`${first} blob 1\nx!`)],
    ['missing empty body terminator', Buffer.from(`${first} blob 0\n`)],
    ['extra frame', Buffer.concat([frame(first, 'x'), frame(second, 'y')])],
    ['extra separator', Buffer.concat([frame(first, 'x'), Buffer.from('\n')])],
    ['missing header', Buffer.alloc(0)],
  ];
  const nonAsciiHeader = frame(first, 'x');
  nonAsciiHeader[0] |= 0x80;
  malformed.push(['non-ASCII header', nonAsciiHeader]);
  for (const [label, bytes] of malformed) {
    throws(() => decodeRevisionBlobBatch(bytes, request), /invalid blob stream/, label);
  }
  const requests = [...request, { path: 'later.ts', id: second }];
  throws(() => decodeRevisionBlobBatch(Buffer.concat([frame(first, 'valid'), frame(first, 'wrong')]), requests), /invalid blob stream/);
  throws(() => decodeRevisionBlobBatch(frame(first, 'valid'), requests), /invalid blob stream/);
  throws(() => decodeRevisionBlobBatch(frame(first, 'valid'), []), /invalid blob stream/);
  for (const id of ['a'.repeat(39), first.toUpperCase(), `${first}\n`, `${first}\r`]) {
    throws(() => decodeRevisionBlobBatch(Buffer.alloc(0), [{ path: 'bad.ts', id }]), /full lowercase Git object IDs/);
  }
});

async function checkNativeFrames(context: TestContext, registered: boolean) {
  // Real generated objects and tree, with no working-tree filename restrictions.
  // Only the setup fetch reads the local donor; the actual scoped reads cannot fetch.
  const root = mkdtempSync(join(tmpdir(), 'repo-master-framed-blobs-'));
  let release = () => {};
  context.after(() => { release(); rmSync(root, { recursive: true, force: true }); });
  const artifact = randomUUID();
  const source = join(root, 'source.git');
  const checkout = join(root, '.public-imports', artifact, 'fixture', 'reader.git');
  mkdirSync(source, { recursive: true });
  mkdirSync(checkout, { recursive: true });
  const binaryPath = registered ? 'git' : '/usr/bin/git';
  const native = (directory: string, args: string[], input?: Buffer, localTransfer = false) =>
    execFileSync(binaryPath, ['-C', directory, ...args], {
      input, encoding: 'utf8', env: {
        PATH: registered ? process.env.PATH ?? '/usr/bin:/bin' : '/usr/bin:/bin',
        HOME: '/dev/null', LANG: 'C', LC_ALL: 'C',
        GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_COUNT: '0',
        GIT_ALLOW_PROTOCOL: localTransfer ? 'file' : '', GIT_NO_LAZY_FETCH: '1', GIT_NO_REPLACE_OBJECTS: '1',
        GIT_AUTHOR_NAME: 'Fixture', GIT_AUTHOR_EMAIL: 'fixture@example.invalid',
        GIT_COMMITTER_NAME: 'Fixture', GIT_COMMITTER_EMAIL: 'fixture@example.invalid',
      },
    }).trim();
  context.diagnostic(`${registered ? 'Registered-local' : 'Verified public'} native receiver: ${native(source, ['--version'])}`);
  native(source, ['init', '--quiet', '--bare', '--object-format=sha1']);
  native(source, ['config', 'uploadpack.allowFilter', 'true']);
  native(source, ['config', 'uploadpack.allowAnySHA1InWant', 'true']);
  const text = Buffer.from('export const source = "résident";\n');
  const newText = Buffer.from('export const source = "second pin";\n');
  const binary = Buffer.from([0xff, 0xfe, 0]);
  const oversized = Buffer.alloc(maxBlobBytes + 1, 0x78);
  const absentContent = Buffer.from('eligible but not locally available\n');
  const oid = (bytes: Buffer) => native(source, ['hash-object', '-w', '--stdin'], bytes);
  const sharedId = oid(text), newId = oid(newText), binaryId = oid(binary), largeId = oid(oversized), absentId = oid(absentContent);
  ok(sharedId !== newId);
  const entries = [
    { path: 'line\nname.ts', id: sharedId }, { path: 'tab\tname.ts', id: sharedId },
    { path: 'unicode-café.ts', id: sharedId }, { path: 'alias.ts', id: sharedId },
    { path: 'binary.ts', id: binaryId }, { path: 'large.ts', id: largeId }, { path: 'missing.ts', id: absentId },
  ];
  const treeOf = (files: typeof entries) => native(source, ['mktree', '-z'],
    Buffer.from(files.map(({ path, id }) => `100644 blob ${id}\t${path}\0`).join('')));
  const commit = native(source, ['commit-tree', treeOf(entries), '-m', 'Generated framing fixture']);
  const nextEntries = entries.map((entry, index) => index === 0 ? { ...entry, id: newId } : entry);
  const nextCommit = native(source, ['commit-tree', treeOf(nextEntries), '-p', commit, '-m', 'Generated second pin']);
  native(source, ['update-ref', 'refs/heads/main', nextCommit]);
  native(checkout, ['init', '--quiet', '--bare', '--object-format=sha1']);
  native(checkout, ['config', 'remote.origin.url', source]);
  native(checkout, ['-c', 'protocol.file.allow=always', 'fetch', '--quiet', '--no-tags', '--depth=1',
    '--filter=blob:none', 'origin', `${commit}:refs/pinned/first`, `${nextCommit}:refs/pinned/second`], undefined, true);
  // Restore only known resident objects; preserve the genuine missing blob.
  for (const [bytes, id] of [[text, sharedId], [newText, newId], [binary, binaryId], [oversized, largeId]] as const) {
    equal(native(checkout, ['hash-object', '-w', '--stdin'], bytes), id);
  }
  writeFileSync(join(checkout, 'config'), publicGitConfig('https://github.com/fixture/reader.git'), { mode: 0o600 });
  if (registered) release = registerLocalGitCheckout(checkout);
  const controller = new AbortController();
  let current = true;
  const scope = { repository: 'fixture/reader', dataKey: `artifact:${artifact}`, signal: controller.signal,
    assert() { if (!current) throw new Error('Generated fixture grant expired'); } };
  const objects = native(checkout, ['count-objects', '-v']);
  await withRepositoryFence(scope, async () => {
    ok((await missingBlobIds(checkout, commit)).has(absentId));
    const names = [...entries.map(({ path }) => path), 'not-tracked.ts', entries[0].path];
    const expected = [
      ...entries.slice(0, 4).map(({ path }) => ({ path, text: text.toString('utf8') })),
      { path: 'binary.ts', skipped: 'binary' }, { path: 'large.ts', skipped: 'too-large' },
      { path: 'missing.ts', skipped: 'missing' }, { path: 'not-tracked.ts', skipped: 'missing' },
      { path: entries[0].path, text: text.toString('utf8') },
    ];
    deepStrictEqual(await readRevisionBlobs(checkout, commit, names), expected);
    deepStrictEqual(await readRevisionBlobs(checkout, nextCommit, names), [
      { path: entries[0].path, text: newText.toString('utf8') }, ...expected.slice(1, -1),
      { path: entries[0].path, text: newText.toString('utf8') },
    ]);
    deepStrictEqual(await readRevisionBlobs(checkout, commit, [entries[0].path]), [expected[0]]);
    const requests = [entries[0], entries[6], entries[4], entries[3], entries[5], entries[0]];
    deepStrictEqual(await readBlobsById(checkout, requests), [expected[0], expected[6], expected[4], expected[3], expected[5], expected[0]]);
    deepStrictEqual(await readGitBlobBatch(checkout, requests, 'workspace'), [expected[0], expected[6], expected[4], expected[3], expected[5], expected[0]]);
    await rejects(readBlobsById(checkout, [{ path: 'invalid.ts', id: `${sharedId}\n` }]), /full lowercase Git object IDs/);
    ok((await missingBlobIds(checkout, commit)).has(absentId));
    ok((await missingBlobIds(checkout, nextCommit)).has(absentId));
  });
  equal(native(checkout, ['count-objects', '-v']), objects);
  // Exercise the real native child, then have the controlled fixture grant
  // expire during the final synchronous text decode, before any bytes return.
  const originalDecode = TextDecoder.prototype.decode;
  const decode = context.mock.method(TextDecoder.prototype, 'decode', function (this: TextDecoder, ...args: Parameters<TextDecoder['decode']>) {
    const value = originalDecode.apply(this, args);
    if (value === text.toString('utf8')) current = false;
    return value;
  });
  try {
    await rejects(withRepositoryFence(scope, () => readBlobsById(checkout, [entries[0]])), /fixture grant expired/);
    equal(current, false, 'expiry must occur at the content decode boundary');
  } finally {
    decode.mock.restore();
  }
  await rejects(async () => withRepositoryFence(scope, () => readBlobsById(checkout, [entries[0]])), /fixture grant expired/);
}

test('verified public native Git reads pinned object frames and preserves exact source categories',
  { skip: process.platform !== 'linux' }, context => checkNativeFrames(context, false));
test('registered local native Git receiver preserves the same pinned source contract',
  { skip: process.platform !== 'linux' }, context => checkNativeFrames(context, true));
