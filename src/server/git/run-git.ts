import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const exec = promisify(execFile);

export const commitPattern = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;

/** Runs a read-only Git command with replacement refs and lazy fetching disabled. */
export async function runGit(
  repository: string,
  args: string[],
  { maxBuffer = 8 * 1024 * 1024 }: { maxBuffer?: number } = {},
): Promise<Buffer> {
  const { stdout } = await exec('git', ['--literal-pathspecs', '-C', repository, ...args], {
    encoding: 'buffer',
    env: { ...process.env, GIT_NO_REPLACE_OBJECTS: '1', GIT_NO_LAZY_FETCH: '1' },
    maxBuffer,
    timeout: 15_000,
  });
  return stdout;
}

export async function requireCommit(repository: string, revision: string): Promise<void> {
  const actual = (await runGit(repository, ['cat-file', '-t', revision])).toString('utf8');
  if (actual.trim() !== 'commit') throw new Error(`Object ${revision} is not a Git commit`);
}
