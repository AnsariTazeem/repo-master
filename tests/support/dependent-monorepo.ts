import { execFileSync, spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

export interface DependentMonorepoOptions {
  /** Packages besides `core`. */
  packages?: number;
  /** Unrelated source files per package. */
  fillerPerPackage?: number;
}

const pad = (n: number) => String(n).padStart(2, '0');
export const changedModuleCount = 120;
/** Path of changed module `i` in the core package; twelve directories of ten modules. */
export const modulePath = (i: number) => `packages/core/src/lib/g${Math.floor(i / 10)}/m${i % 10}.ts`;
export const packagePath = (n: number) => `packages/p${pad(n)}`;
/** A dependent six directories below its package's source root, in another package than the changed code. */
export const deepPath = 'packages/p07/src/a/b/c/d/e/f/deep.ts';
export const deepCaller = 'packages/p07/src/top.ts';

const helper = (i: number, value: number) => `export function helper${i}() {\n  return ${value};\n}\n\nexport const label${i} = 'm${i}';\n`;

/**
 * A pnpm workspace with a `core` package of 120 modules and many other packages of unrelated files. Other packages
 * use the core modules by package name, through the package entry, by subpath and through a path alias, at different
 * depths. Commit two changes every core module; commit three changes five of them again.
 */
export async function createDependentMonorepo({ packages = 20, fillerPerPackage = 1000 }: DependentMonorepoOptions = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'repo-master-dependents-'));
  const git = (...args: string[]) => execFileSync('git', ['-C', dir, ...args], { encoding: 'utf8', env: { ...process.env, GIT_CONFIG_COUNT: '0' } }).trim();
  git('init', '--quiet', '--initial-branch=main');
  for (const [key, value] of [['user.name', 'Fixture'], ['user.email', 'fixture@example.invalid'], ['commit.gpgsign', 'false']]) git('config', key, value);

  const child = spawn('git', ['-C', dir, 'fast-import', '--quiet'], { stdio: ['pipe', 'ignore', 'pipe'] });
  let failure = '';
  child.stderr.on('data', (chunk) => (failure += chunk));
  const closed = new Promise<void>((resolve, reject) => child.on('close', (code) => (code === 0 ? resolve() : reject(new Error(failure)))));
  let buffered: string[] = [];
  let size = 0;
  const drain = async () => {
    const text = buffered.join('');
    buffered = [];
    size = 0;
    if (text) await new Promise<void>((resolve, reject) => child.stdin.write(text, (error) => (error ? reject(error) : resolve())));
  };
  const write = async (text: string) => {
    buffered.push(text);
    size += text.length;
    if (size > 1 << 20) await drain();
  };
  const file = (path: string, content: string) => write(`M 100644 inline ${path}\ndata ${Buffer.byteLength(content)}\n${content}\n`);
  let mark = 0;
  const commit = async (message: string, body: () => Promise<void>) => {
    mark += 1;
    await write(`commit refs/heads/main\nmark :${mark}\ncommitter Fixture <fixture@example.invalid> ${1700000000 + mark} +0000\ndata ${message.length}\n${message}\n`);
    if (mark > 1) await write(`from :${mark - 1}\n`);
    await body();
    await write('\n');
  };

  const expected = new Map<string, string[]>();
  const uses = (dependent: string, ...modules: number[]) => {
    for (const i of modules) expected.set(modulePath(i), [...(expected.get(modulePath(i)) ?? []), dependent]);
  };

  await commit('Create workspace', async () => {
    await file('pnpm-workspace.yaml', "packages:\n  - 'packages/*'\n");
    await file('package.json', '{"name":"mono","private":true}\n');
    await file('tsconfig.base.json', `${JSON.stringify({ compilerOptions: { baseUrl: '.', paths: { '@core/*': ['packages/core/src/*'] } } }, null, 2)}\n`);
    await file('packages/core/package.json', '{"name":"@mono/core","version":"1.0.0"}\n');
    for (let i = 0; i < changedModuleCount; i += 1) await file(modulePath(i), helper(i, i));
    // The package entry re-exports the first ten modules.
    await file('packages/core/src/index.ts', Array.from({ length: 10 }, (_, i) => `export * from './lib/g0/m${i}';\n`).join(''));
    // Users inside the package, by relative path, one per group of ten.
    for (let g = 0; g < 12; g += 1) {
      const path = `packages/core/src/lib/use/u${g}.ts`;
      await file(path, `import { helper${g * 10 + 1} } from '../g${g}/m1';\nexport function use${g}() {\n  return helper${g * 10 + 1}();\n}\n`);
      uses(path, g * 10 + 1);
    }

    for (let n = 1; n <= packages; n += 1) {
      const root = packagePath(n);
      await file(`${root}/package.json`, `${JSON.stringify({ name: `@mono/p${pad(n)}`, version: '1.0.0', dependencies: { '@mono/core': 'workspace:*' } })}\n`);
      await file(`${root}/src/index.ts`, `export const name${n} = 'p${n}';\n`);
      for (let f = 0; f < fillerPerPackage; f += 1) {
        // Some unrelated files mention a module name in text, so a text search finds more than the real importers.
        const decoy = f % 97 === 0 ? `export const note${f} = 'see lib/g0/m${f % 10}';\n` : '';
        await file(`${root}/src/filler/d${pad(f % 40)}/f${f}.ts`, `${decoy}export const f${f} = ${f};\n`);
      }
      // One user of each kind per package, spread over the changed modules.
      const byEntry = `${root}/src/feature/entry.ts`;
      await file(byEntry, `import { helper${n % 10} } from '@mono/core';\nexport function entry${n}() {\n  return helper${n % 10}();\n}\n`);
      uses(byEntry, n % 10);
      const bySubpath = `${root}/src/feature/subpath.ts`;
      const sub = 10 + ((n * 7) % 110);
      await file(bySubpath, `import { helper${sub} } from '@mono/core/lib/g${Math.floor(sub / 10)}/m${sub % 10}';\nexport function subpath${n}() {\n  return helper${sub}();\n}\n`);
      uses(bySubpath, sub);
      const byAlias = `${root}/src/feature/alias.ts`;
      const aliased = 10 + ((n * 13) % 110);
      await file(byAlias, `import { helper${aliased} } from '@core/lib/g${Math.floor(aliased / 10)}/m${aliased % 10}';\nexport function alias${n}() {\n  return helper${aliased}();\n}\n`);
      uses(byAlias, aliased);
      // A second hop: the package's page uses all three users.
      await file(
        `${root}/src/feature/page.ts`,
        `import { entry${n} } from './entry';\nimport { subpath${n} } from './subpath';\nimport { alias${n} } from './alias';\nexport function page${n}() {\n  return [entry${n}(), subpath${n}(), alias${n}()];\n}\n`,
      );
    }
    await file(deepPath, "import { helper7 } from '@mono/core';\nexport function deep() {\n  return helper7();\n}\n");
    uses(deepPath, 7);
    await file(deepCaller, "import { deep } from './a/b/c/d/e/f/deep';\nexport function top() {\n  return deep();\n}\n");
    await file('README.md', '# Workspace\n');
  });
  await commit('Change every core module', async () => {
    for (let i = 0; i < changedModuleCount; i += 1) await file(modulePath(i), helper(i, i + 1000));
  });
  await commit('Change five core modules', async () => {
    for (let i = 0; i < 5; i += 1) await file(modulePath(i * 20), helper(i * 20, i + 2000));
  });
  await drain();
  child.stdin.end();
  await closed;

  const [second, first, base] = [git('rev-parse', 'main'), git('rev-parse', 'main~1'), git('rev-parse', 'main~2')];
  return {
    dir,
    git,
    /** The merge that changes all 120 modules. */
    first: { before: base, landed: first },
    /** The merge that changes five of them again. */
    second: { before: first, landed: second },
    totalSourceFiles: packages * (fillerPerPackage + 5) + changedModuleCount + 13 + 2,
    /** Files that use each changed module directly. */
    expected,
    remove: () => rmSync(dir, { recursive: true, force: true }),
  };
}
