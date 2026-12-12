import { execFileSync, spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

export interface SyntheticOptions {
  packages?: number;
  filesPerPackage?: number;
}

const pad = (n: number) => String(n).padStart(2, '0');
export const packageDir = (n: number) => `packages/pkg-${pad(n)}`;
export const packageName = (n: number) => `@mono/pkg-${pad(n)}`;

/** Packages package `n` imports: the two before it, by name, plus the one before those through a path alias. */
export const dependenciesOf = (n: number) => [n - 1, n - 2].filter((dep) => dep >= 0);
export const aliasDependencyOf = (n: number) => (n >= 3 ? n - 3 : undefined);

class Stream {
  chunks: string[] = [];
  size = 0;
  flush: (text: string) => Promise<void>;
  constructor(flush: (text: string) => Promise<void>) {
    this.flush = flush;
  }
  async write(text: string) {
    this.chunks.push(text);
    this.size += text.length;
    if (this.size > 1 << 20) await this.drain();
  }
  async drain() {
    const text = this.chunks.join('');
    this.chunks = [];
    this.size = 0;
    if (text) await this.flush(text);
  }
}

/**
 * A repository with a pnpm workspace of many packages, thousands of files, imports between packages by name
 * and through path aliases, and one later commit that changes files of a single package.
 * It is written with one fast-import stream so a very large tree is cheap to build.
 */
export async function createSyntheticMonorepo({ packages = 40, filesPerPackage = 3000 }: SyntheticOptions = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'repo-master-monorepo-'));
  const git = (...args: string[]) => execFileSync('git', ['-C', dir, ...args], { encoding: 'utf8', env: { ...process.env, GIT_CONFIG_COUNT: '0' } }).trim();
  git('init', '--quiet', '--initial-branch=main');
  for (const [key, value] of [
    ['user.name', 'Fixture'],
    ['user.email', 'fixture@example.invalid'],
    ['commit.gpgsign', 'false'],
    ['uploadpack.allowFilter', 'true'],
    ['uploadpack.allowAnySHA1InWant', 'true'],
  ]) git('config', key, value);

  const child = spawn('git', ['-C', dir, 'fast-import', '--quiet'], { stdio: ['pipe', 'ignore', 'pipe'] });
  let failure = '';
  child.stderr.on('data', (chunk) => (failure += chunk));
  const closed = new Promise<void>((resolve, reject) => child.on('close', (code) => (code === 0 ? resolve() : reject(new Error(failure)))));
  const out = new Stream(
    (text) =>
      new Promise((resolve, reject) => {
        child.stdin.write(text, (error) => (error ? reject(error) : resolve()));
      }),
  );
  const file = (path: string, content: string) => out.write(`M 100644 inline ${path}\ndata ${Buffer.byteLength(content)}\n${content}\n`);
  const commit = async (ref: string, message: string, parent: string | undefined, body: () => Promise<void>) => {
    await out.write(`commit ${ref}\ncommitter Fixture <fixture@example.invalid> 1700000000 +0000\ndata ${message.length}\n${message}\n`);
    if (parent) await out.write(`from ${parent}\n`);
    await body();
    await out.write('\n');
  };

  await commit('refs/heads/main', 'Create workspace', undefined, async () => {
    await file('pnpm-workspace.yaml', "packages:\n  - 'packages/*'\n");
    await file('package.json', '{"name":"mono","private":true}\n');
    const paths: Record<string, string[]> = {};
    for (let n = 0; n < packages; n += 1) paths[`@alias/p${pad(n)}`] = [`${packageDir(n)}/src/index.ts`];
    await file('tsconfig.base.json', `${JSON.stringify({ compilerOptions: { baseUrl: '.', paths } }, null, 2)}\n`);
    for (let n = 0; n < packages; n += 1) {
      const dependencies = Object.fromEntries(dependenciesOf(n).map((dep) => [packageName(dep), 'workspace:*']));
      await file(`${packageDir(n)}/package.json`, `${JSON.stringify({ name: packageName(n), version: '1.0.0', dependencies })}\n`);
      const alias = aliasDependencyOf(n);
      const imports = [
        ...dependenciesOf(n).map((dep) => `import { value${dep} } from '${packageName(dep)}';`),
        ...(alias === undefined ? [] : [`import { value${alias} } from '@alias/p${pad(alias)}';`]),
      ];
      await file(`${packageDir(n)}/src/index.ts`, `${imports.join('\n')}\nexport const value${n} = ${n};\n`);
      for (let f = 0; f < filesPerPackage - 2; f += 1) {
        await file(`${packageDir(n)}/src/d${pad(f % 50)}/f${f}.ts`, `export const f${f} = ${f};\n`);
      }
    }
    await file('README.md', '# Workspace\n');
  });
  await out.drain();
  await commit('refs/heads/main', 'Change one package', undefined, async () => {
    await file(`${packageDir(5)}/src/d00/f0.ts`, 'export const f0 = 1000;\n');
    await file(`${packageDir(5)}/src/added.ts`, `import { value3 } from '${packageName(3)}';\nexport const added = value3;\n`);
  });
  await out.drain();
  child.stdin.end();
  await closed;

  const landed = git('rev-parse', 'main');
  const before = git('rev-parse', 'main~1');
  /** GitHub REST routes for one merged pull request that landed the second commit. */
  const routes = (owner: string, name: string, number = 1): Record<string, unknown> => {
    const listing = [{ number, merged_at: '2026-02-01T00:00:00Z', title: 'Change one package' }];
    return {
      [`/repos/${owner}/${name}/pulls?state=closed&base=main&sort=updated&direction=desc&per_page=10&page=1`]: listing,
      [`/repos/${owner}/${name}/pulls?state=closed&base=main&sort=updated&direction=desc&per_page=100&page=1`]: listing,
      [`/repos/${owner}/${name}/pulls/${number}`]: {
        html_url: `https://github.com/${owner}/${name}/pull/${number}`,
        merged_at: '2026-02-01T00:00:00Z',
        commits: 1,
        merge_commit_sha: landed,
        base: { sha: before },
        head: { sha: landed },
      },
      [`/repos/${owner}/${name}/pulls/${number}/commits?per_page=100`]: [{ sha: landed, parents: [{ sha: before }], commit: { message: 'Change one package' } }],
      [`/repos/${owner}/${name}/commits/${landed}`]: { sha: landed, parents: [{ sha: before }], commit: { message: 'Change one package' } },
    };
  };
  return {
    dir,
    routes,
    before,
    landed,
    git,
    packages,
    totalFiles: packages * filesPerPackage + 5,
    changedPaths: [`${packageDir(5)}/src/d00/f0.ts`, `${packageDir(5)}/src/added.ts`],
    remove: () => rmSync(dir, { recursive: true, force: true }),
  };
}
