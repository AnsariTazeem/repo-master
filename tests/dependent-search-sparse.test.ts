import { deepStrictEqual, equal, ok } from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { withRepositoryFence } from '../src/server/access/index.ts';
import { publicGitConfig } from '../src/server/git/public-fetch-policy.ts';
import { missingBlobIds } from '../src/server/git/index.ts';
import { searchRevision } from '../src/server/indexing/dependent-search.ts';
import { createSourceRepository } from './support/blobless-repo.ts';

/**
 * Genuine shallow/partial checkout. The missing blob is referenced by two
 * eligible paths, so counting diagnostics or object IDs is not sufficient.
 * Both old Git (success + diagnostic) and newer Git (nonzero + diagnostic)
 * must produce the identical conservative result.
 */
for (const scoped of [false, true]) {
  test(`sparse native grep preserves resident candidates and missing path coverage (${scoped ? 'sealed' : 'local'})`, async context => {
    const source = createSourceRepository();
    const root = mkdtempSync(join(tmpdir(), 'repo-master-sparse-search-'));
    context.after(() => { source.remove(); rmSync(root, { recursive: true, force: true }); });
    const artifact = randomUUID();
    const local = scoped ? join(root, '.public-imports', artifact, 'acme', 'widgets.git') : join(root, 'local.git');
    const git = scoped ? '/usr/bin/git' : 'git';
    const resident = "import { target } from './target';\nexport const a = target;\n";
    const unrelated = 'export const unrelated = true;\n';
    const missing = "import { target } from './target';\nexport const missing = target;\n";
    const revision = source.commit({
      'src/a-present.ts': resident,
      'src/b-resident-unmatched.ts': unrelated,
      'src/y-missing.ts': missing,
      'src/z-missing.ts': missing,
      'docs/ignored.md': 'other extension content\n',
      'node_modules/ignored.ts': missing,
    });
    const env = {
      ...process.env, GIT_CONFIG_COUNT: '0', GIT_NO_LAZY_FETCH: '1', GIT_NO_REPLACE_OBJECTS: '1',
      GIT_ALLOW_PROTOCOL: '', LC_ALL: 'C',
    };
    const native = (args: string[], input?: string) => execFileSync(git, ['-C', local, ...args], { encoding: 'utf8', env, input }).trim();
    mkdirSync(dirname(local), { recursive: true });
    execFileSync(git, ['init', '--quiet', '--bare', local], { env });
    native(['config', 'remote.origin.url', source.dir]);
    // Only this explicit local fixture setup transfers objects, never the search.
    execFileSync(git, ['-C', local, 'fetch', '--quiet', '--no-tags', '--depth=1', '--filter=blob:none',
      'origin', revision + ':refs/pinned/fixture'], { env: { ...env, GIT_ALLOW_PROTOCOL: 'file' } });
    for (const content of [resident, unrelated]) native(['hash-object', '-w', '--stdin'], content);
    if (scoped) writeFileSync(join(local, 'config'), publicGitConfig('https://github.com/acme/widgets.git'), { mode: 0o600 });
    const missingOid = native(['rev-parse', revision + ':src/y-missing.ts']);
    equal(missingOid, native(['rev-parse', revision + ':src/z-missing.ts']));
    const nativeResult = spawnSync(git, ['-C', local, 'grep', '-l', '-z', '-I', '-F', '--no-color',
      '-e', '/target', revision, '--', '*.ts'], { env, encoding: 'utf8' });
    ok(nativeResult.stderr.length > 0, 'fixture must expose the real unreadable-blob diagnostic');
    let fenceChecks = 0;
    const proof = async () => {
      const before = [...await missingBlobIds(local, revision)].sort();
      ok(before.includes(missingOid), 'eligible source was absent before the search');
      const objects = native(['count-objects', '-v']);
      const baselineStart = fenceChecks;
      const found = await searchRevision(local, revision, [{ patterns: ['/target'], extensions: ['.ts'] }]);
      const baselineChecks = fenceChecks - baselineStart;
      deepStrictEqual([...found.paths].sort(), ['src/a-present.ts']);
      equal(found.notDownloaded, 2, 'count each eligible unreadable path, not one shared object or the generated path');
      equal(found.oversized, 0);
      const none = await searchRevision(local, revision, [{ patterns: ['not-a-match'], extensions: ['.ts'] }]);
      deepStrictEqual([...none.paths], []);
      equal(none.notDownloaded, 2, 'no resident match must not mean all eligible files were searched');
      const many = [...Array.from({length: 2_400}, (_, i) => 'generated-prefix-'+i+'/target'), '/target'];
      const groups = [
        { patterns: many, extensions: ['.ts'] },
        { patterns: ['unrelated'], extensions: ['.ts'], words: true },
      ];
      const knownMissingStart = fenceChecks;
      const noSpeculation = await searchRevision(local, revision, groups, false);
      const knownMissingChecks = fenceChecks - knownMissingStart;
      deepStrictEqual([...noSpeculation.paths].sort(), ['src/a-present.ts', 'src/b-resident-unmatched.ts']);
      equal(noSpeculation.notDownloaded, 2, 'known missing data uses original sparse diagnostic coverage');
      equal(noSpeculation.oversized, 0);
      if (scoped) {
        equal(knownMissingChecks, baselineChecks, 'known missing input performs the original native and sparse proof checks, with no speculative plan or read');
        const uncertainStart = fenceChecks;
        const compact = await searchRevision(local, revision, groups, true);
        deepStrictEqual([...compact.paths].sort(), [...noSpeculation.paths].sort());
        equal(compact.notDownloaded, noSpeculation.notDownloaded, 'speculation cannot hide original sparse diagnostic coverage');
        equal(compact.oversized, noSpeculation.oversized);
        ok(fenceChecks - uncertainStart > knownMissingChecks, 'enabled but unproven source state still exercises original native replay');
      }
      deepStrictEqual([...await missingBlobIds(local, revision)].sort(), before);
      equal(native(['count-objects', '-v']), objects, 'passive search must not add any Git object or pack');
    };
    if (scoped) {
      const controller = new AbortController();
      await withRepositoryFence({ repository: 'acme/widgets', dataKey: 'artifact:' + artifact, signal: controller.signal, assert() { fenceChecks++; } }, proof);
    } else await proof();
  });
}
