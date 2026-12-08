import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import type { TestContext } from 'node:test';
import type { RepositoryRecord } from '../../src/server/repositories/catalog.ts';

/** A throwaway repository at `<root>/acme/app.git` with one commit per file set. */
export function createMergeRepo(context: TestContext, ...revisions: Array<Record<string, string>>) {
  const root = mkdtempSync(join(tmpdir(), 'repo-master-merge-'));
  context.after(() => rmSync(root, { recursive: true, force: true }));
  const dir = join(root, 'acme', 'app.git');
  mkdirSync(dir, { recursive: true });
  const git = (...args: string[]) =>
    execFileSync('git', ['-c', 'commit.gpgsign=false', '-C', dir, ...args], { encoding: 'utf8', env: { ...process.env, GIT_CONFIG_COUNT: '0' } }).trim();
  git('init', '-q');
  const commits = revisions.map((files) => {
    for (const [path, content] of Object.entries(files)) {
      mkdirSync(dirname(join(dir, path)), { recursive: true });
      writeFileSync(join(dir, path), content);
    }
    git('add', '-A');
    git('commit', '-q', '-m', 'change');
    return git('rev-parse', 'HEAD');
  });
  const repository = (merges: Array<[number, number, number]>): RepositoryRecord => ({
    owner: 'acme',
    name: 'app',
    defaultBranch: 'main',
    merges: merges.map(([number, before, landed]) => ({
      number,
      url: `https://github.com/acme/app/pull/${number}`,
      before: commits[before],
      landed: commits[landed],
    })),
  });
  return { root, commits, repository };
}
