import { execFile } from 'node:child_process';
import { mkdir } from 'node:fs/promises';
import { dirname } from 'node:path';
import { promisify } from 'node:util';

const exec = promisify(execFile);

async function git(repository: string, remote: string | undefined, args: string[], timeout = 15_000) {
  // Only the repository's own transport is allowed, and no hook or filter from fetched data can run.
  const transport = remote?.startsWith('https://') === false ? ['-c', 'protocol.file.allow=always'] : [];
  const { stdout } = await exec(
    'git',
    ['-C', repository, '-c', 'protocol.allow=never', '-c', 'protocol.https.allow=always', ...transport, '-c', 'core.hooksPath=/dev/null', ...args],
    {
      encoding: 'utf8',
      env: { ...process.env, GIT_TERMINAL_PROMPT: '0', GIT_NO_REPLACE_OBJECTS: '1', GIT_NO_LAZY_FETCH: '1' },
      maxBuffer: 8 * 1024 * 1024,
      timeout,
    },
  );
  return stdout;
}

/** Creates the bare repository if needed and points `origin` at the remote. */
export async function prepareRepository(path: string, remote: string): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  await exec('git', ['init', '--bare', '--quiet', path], { timeout: 15_000 });
  await git(path, remote, ['config', 'remote.origin.url', remote]);
}

export interface WantedCommit {
  revision: string;
  /** Local ref that keeps the fetched commit reachable. */
  ref: string;
}

/** Fetches only the named commits with a bounded history depth and without file contents. */
export async function fetchCommits(path: string, remote: string, wanted: WantedCommit[], depth: number): Promise<void> {
  await git(
    path,
    remote,
    [
      'fetch', '--quiet', '--no-tags', '--no-write-fetch-head', '--no-recurse-submodules', '--force',
      `--depth=${depth}`, '--filter=blob:none', 'origin',
      ...wanted.map(({ revision, ref }) => `${revision}:${ref}`),
    ],
    180_000,
  );
}

export interface ChainCommit {
  sha: string;
  subject: string;
}

/** Follows first parents from a commit, newest first. */
export async function firstParentChain(path: string, revision: string, count: number): Promise<ChainCommit[]> {
  const output = await git(path, undefined, ['log', '--first-parent', '-z', `--max-count=${count}`, '--format=%H%x1f%s', revision, '--']);
  return output
    .split('\0')
    .filter(Boolean)
    .map((record) => {
      const [sha, subject = ''] = record.split('\x1f');
      return { sha: sha.trim(), subject };
    });
}
