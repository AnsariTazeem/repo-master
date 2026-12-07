import { mkdir } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { runGit } from './run-git.ts';

async function git(repository: string, remote: string | undefined, args: string[], timeout = 15_000) {
  const stdout = await runGit(repository, args, { network: { remote }, maxBuffer: 8 * 1024 * 1024, timeout });
  return stdout.toString('utf8');
}

/** Creates the bare repository if needed and points `origin` at the remote. */
export async function prepareRepository(path: string, remote: string): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  await runGit(dirname(resolve(path)), ['init', '--bare', '--quiet', resolve(path)], { network: { remote } });
  await git(path, remote, ['config', 'remote.origin.url', remote]);
}

export interface WantedCommit {
  revision: string;
  /** Local ref that keeps the fetched commit reachable. */
  ref: string;
}

/** Fetches only the named commits with a bounded history depth. */
export async function fetchCommits(path: string, remote: string, wanted: WantedCommit[], depth: number): Promise<void> {
  await git(
    path,
    remote,
    [
      'fetch', '--quiet', '--no-tags', '--no-write-fetch-head', '--no-recurse-submodules', '--force',
      `--depth=${depth}`, 'origin',
      ...wanted.map(({ revision, ref }) => `${revision}:${ref}`),
    ],
    180_000,
  );
  await removePromisors(path);
}

/** Removes promisor remote entries left behind by prior partial-clone fetches. */
async function removePromisors(path: string): Promise<void> {
  try {
    await runGit(path, ['config', '--unset', 'remote.origin.promisor']);
  } catch {
    // Not set; nothing to remove.
  }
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
