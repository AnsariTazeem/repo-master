import { deepStrictEqual, equal, ok, rejects } from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { withRepositoryFence } from '../src/server/access/index.ts';
import { publicGitConfig, registerLocalGitCheckout } from '../src/server/git/public-fetch-policy.ts';
import { forgetWorkspaces, loadWorkspace } from '../src/server/packages/index.ts';

const core = 'packages/café\ncore', ui = 'packages/tab\tui', bad = 'packages/bad', large = 'packages/large';
const manifest = JSON.stringify({ workspaces: ['packages/*'] });
const imports = '\ufeffimport { thing } from "@mapped/thing";\nimport "@local/core";\nthing();\n';
const config = '\ufeff' + JSON.stringify({ compilerOptions: { baseUrl: '.', paths: { '@mapped/*': [core + '/src/*'] } } });

function repository(context: TestContext, registered: boolean) {
  const root = mkdtempSync(join(tmpdir(), 'repo-master-workspace-frames-'));
  const artifact = randomUUID();
  const checkout = join(root, '.public-imports', artifact, 'fixture', 'workspace.git');
  mkdirSync(checkout, { recursive: true });
  const native = (args: string[], input?: string | Buffer) =>
    execFileSync('/usr/bin/git', ['-C', checkout, ...args], {
      input, encoding: 'utf8', env: {
        PATH: '/usr/bin:/bin', HOME: '/dev/null', LANG: 'C', LC_ALL: 'C',
        GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_COUNT: '0',
        GIT_ALLOW_PROTOCOL: '', GIT_NO_LAZY_FETCH: '1', GIT_NO_REPLACE_OBJECTS: '1',
        GIT_AUTHOR_NAME: 'Fixture', GIT_AUTHOR_EMAIL: 'fixture@example.invalid',
        GIT_COMMITTER_NAME: 'Fixture', GIT_COMMITTER_EMAIL: 'fixture@example.invalid',
      },
    }).trim();
  native(['init', '--quiet', '--bare', '--object-format=sha1']);
  const blob = (text: string | Buffer) => native(['hash-object', '-w', '--stdin'], text);
  type Row = Readonly<{ name: string; oid: string; directory?: boolean }>;
  const tree = (rows: Row[]) => native(['mktree', '-z'], Buffer.from(rows.map(row =>
    (row.directory ? '040000 tree ' : '100644 blob ') + row.oid + '\t' + row.name + '\0').join('')));
  const source = (rows: Row[]) => ({ name: 'src', oid: tree(rows), directory: true });
  const importId = blob(imports);
  const packages = tree([
    { name: core.slice(9), oid: tree([{ name: 'package.json', oid: blob('{"name":"@local/core"}') },
      source([{ name: 'thing.ts', oid: blob('export function thing(){ return 1 }\n') }])]), directory: true },
    { name: ui.slice(9), oid: tree([{ name: 'package.json', oid: blob('{"name":"@local/ui"}') },
      source([{ name: 'index.ts', oid: importId }, { name: 'alias.ts', oid: importId }])]), directory: true },
    { name: 'bad', oid: tree([{ name: 'package.json', oid: blob(Buffer.concat([
      Buffer.from('{"name":"@invalid/'), Buffer.from([0xff]), Buffer.from('"}'),
    ])) }]), directory: true },
    { name: 'large', oid: tree([{ name: 'package.json', oid: blob(Buffer.alloc(1024 * 1024 + 1, 0x20)) }]), directory: true },
  ]);
  const rootTree = tree([{ name: 'package.json', oid: blob(manifest) },
    { name: 'tsconfig.json', oid: blob(config) }, { name: 'packages', oid: packages, directory: true }]);
  const revision = native(['commit-tree', rootTree, '-m', 'Generated workspace frames']);
  native(['update-ref', 'refs/heads/main', revision]);
  writeFileSync(join(checkout, 'config'), publicGitConfig('https://github.com/fixture/workspace.git'), { mode: 0o600 });
  const release = registered ? registerLocalGitCheckout(checkout) : () => {};
  context.after(() => { forgetWorkspaces(checkout); release(); rmSync(root, { recursive: true, force: true }); });
  let active = true;
  const scope = {
    repository: 'fixture/workspace', dataKey: 'artifact:' + artifact,
    assert() { if (!active) throw new Error('Generated workspace grant expired'); },
  };
  return { root, checkout, revision, native, scope, revoke: () => { active = false; }, restore: () => { active = true; } };
}

type WorkspaceFixture = ReturnType<typeof repository>;
const read = (fixture: WorkspaceFixture) => withRepositoryFence(fixture.scope, () => loadWorkspace(fixture.checkout, fixture.revision));

async function verifyWorkspace(fixture: WorkspaceFixture) {
  const workspace = await read(fixture);
  const names = new Map(workspace.packages.map(pkg => [pkg.path, pkg.name]));
  equal(names.get(core), '@local/core');
  equal(names.get(ui), '@local/ui');
  // Invalid UTF-8 is not a valid manifest name; the existing detector leaves the folder fallback.
  equal(names.get(bad), 'bad');
  equal(names.get(large), 'large');
  equal(workspace.resolver.packageOf(ui + '/src/index.ts')?.path, ui);
  deepStrictEqual(workspace.resolver.locate(ui + '/src/index.ts', '@mapped/thing'), [core + '/src/thing']);
  equal(workspace.resolver.resolve(ui + '/src/index.ts', '@local/core')?.path, core);
  ok(workspace.edges.some(edge => edge.from === ui && edge.to === core && edge.weight === 4));
  equal(workspace.totalFiles, 9);
  return workspace;
}

test('workspace joins exact resident manifest and sampled file frames through verified native Git',
  { skip: process.platform !== 'linux' }, async context => {
    const fixture = repository(context, false);
    const objects = fixture.native(['count-objects', '-v']);
    await verifyWorkspace(fixture);
    equal(fixture.native(['count-objects', '-v']), objects);
  });

test('a malformed or diagnostic workspace stream rejects concurrent readers and allows the exact pin to retry',
  { skip: process.platform !== 'linux' }, async context => {
    const fixture = repository(context, true);
    const objects = fixture.native(['count-objects', '-v']);
    const bin = join(fixture.root, 'bin');
    mkdirSync(bin, { mode: 0o700 });
    const executable = join(bin, 'git');
    const path = process.env.PATH;
    try {
      for (const [after, error] of [
        ["printf '\\n'", /invalid blob stream/],
        ["printf 'Generated read diagnostic\\n' >&2", /could not read revision files/],
      ] as const) {
        writeFileSync(executable, [
          '#!/bin/sh',
          'if [ "$4" = cat-file ] && [ "$5" = --batch ]; then',
          '  /usr/bin/git "$@" || exit "$?"',
          '  ' + after,
          'else',
          '  exec /usr/bin/git "$@"',
          'fi',
        ].join('\n') + '\n', { mode: 0o700 });
        process.env.PATH = bin + ':' + (path ?? '/usr/bin:/bin');
        const pending = read(fixture), duplicate = read(fixture);
        equal(pending, duplicate, 'identical workspace readers must share only in-flight work');
        await Promise.all([rejects(pending, error), rejects(duplicate, error)]);
        // Do not manually clear the cache: the failed shared promise must evict itself.
      }
    } finally {
      if (path === undefined) delete process.env.PATH; else process.env.PATH = path;
    }
    await verifyWorkspace(fixture);
    equal(fixture.native(['count-objects', '-v']), objects);
  });

test('workspace decoding cannot cache text after the captured repository grant expires',
  { skip: process.platform !== 'linux' }, async context => {
    const fixture = repository(context, false);
    const objects = fixture.native(['count-objects', '-v']);
    const original = TextDecoder.prototype.decode;
    let expired = false;
    const decode = context.mock.method(TextDecoder.prototype, 'decode', function (this: TextDecoder, ...args: Parameters<TextDecoder['decode']>) {
      const value = original.apply(this, args);
      if (value === manifest) { expired = true; fixture.revoke(); }
      return value;
    });
    try {
      await rejects(read(fixture), /Generated workspace grant expired/);
      equal(expired, true);
    } finally { decode.mock.restore(); }
    fixture.restore();
    // Again use the exact same key: no poisoned workspace resolver after a failed fence.
    await verifyWorkspace(fixture);
    equal(fixture.native(['count-objects', '-v']), objects);
  });
