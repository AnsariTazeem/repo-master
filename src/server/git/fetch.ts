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

const partialCloneKeys = ['remote.origin.promisor', 'remote.origin.partialclonefilter', 'extensions.partialclone'];

/** True when the repository still carries a promisor remote or blob filter from an earlier partial fetch. */
export async function isPartialClone(path: string): Promise<boolean> {
  for (const key of partialCloneKeys) {
    try {
      await runGit(path, ['config', '--get', key]);
      return true;
    } catch {
      // Not set.
    }
  }
  return false;
}

/** Removes the promisor remote and blob filter so later fetches transfer file contents. */
async function dropPartialClone(path: string): Promise<void> {
  for (const key of partialCloneKeys) {
    try {
      await runGit(path, ['config', '--unset-all', key]);
    } catch {
      // Not set.
    }
  }
}

const fetchArguments = (depth: number, wanted: WantedCommit[], extra: string[] = []) => [
  'fetch', '--quiet', '--no-tags', '--no-write-fetch-head', '--no-recurse-submodules', '--force',
  `--depth=${depth}`, ...extra, 'origin',
  ...wanted.map(({ revision, ref }) => `${revision}:${ref}`),
];

/** Fetches only the named commits with a bounded history depth, including their file contents. */
export async function fetchCommits(path: string, remote: string, wanted: WantedCommit[], depth: number): Promise<void> {
  await dropPartialClone(path);
  await git(path, remote, fetchArguments(depth, wanted), 180_000);
}

/**
 * Turns a repository that was fetched without file contents into a complete one for the named commits.
 * Does nothing when the repository is not a partial clone.
 */
export async function repairPartialClone(path: string, remote: string, wanted: WantedCommit[], depth = 1): Promise<boolean> {
  if (!(await isPartialClone(path))) return false;
  await dropPartialClone(path);
  if (wanted.length > 0) await git(path, remote, fetchArguments(depth, wanted, ['--refetch']), 180_000);
  return true;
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
