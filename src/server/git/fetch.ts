import { assertStorageCapacity, storageMetadataBytes, storageMetadataInodes } from '../capacity/index.ts';
import { isLocalGitPath, isRegisteredLocalCheckout, publicGitConfig, registerLocalGitCheckout, requirePublicGitOrigin, verifyPublicGitCheckout } from './public-fetch-policy.ts';
import { mkdir, realpath, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { runGit } from './run-git.ts';

async function git(repository: string, remote: string | undefined, args: string[], timeout = 15_000, signal?: AbortSignal) {
  const publicNetwork = remote !== undefined && !isLocalGitPath(remote);
  if (remote !== undefined) {
    if (publicNetwork) await verifyPublicGitCheckout(repository, remote);
    else if (!isRegisteredLocalCheckout(repository)) throw new Error('Local Git checkout was not configured.');
  }
  const policy = publicNetwork ? { publicNetwork: true } : remote ? { network: { remote } } : {};
  const stdout = await runGit(repository, args, { ...policy, maxBuffer: 8 * 1024 * 1024, timeout, signal });
  return stdout.toString('utf8');
}

/** Creates the bare repository if needed and points `origin` at the remote. */
export async function prepareRepository(path: string, remote: string): Promise<void> {
  assertStorageCapacity('git', storageMetadataBytes, storageMetadataInodes);
  if (!isLocalGitPath(remote)) {
    requirePublicGitOrigin(path, remote);
    await mkdir(dirname(path), { recursive: true, mode: 0o700 });
    if (await realpath(dirname(path)) !== resolve(dirname(path))) throw new Error('Public Git checkout could not be verified.');
    let created = false;
    try { await mkdir(path, { mode: 0o700 }); created = true; }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error; }
    if (created) {
      await runGit(path, ['init', '--bare', '--quiet', '--template='], { publicNetwork: true });
      assertStorageCapacity('git', storageMetadataBytes, storageMetadataInodes);
      await writeFile(join(path, 'config'), publicGitConfig(remote), { mode: 0o600 });
    }
    await verifyPublicGitCheckout(path, remote);
    return;
  }
  registerLocalGitCheckout(path);
  await mkdir(dirname(path), { recursive: true });
  await runGit(dirname(resolve(path)), ['init', '--bare', '--quiet', resolve(path)], { network: { remote } });
  await git(path, remote, ['config', 'remote.origin.url', remote]);
}

export interface WantedCommit {
  revision: string;
  /** Local ref that keeps the fetched commit reachable. */
  ref: string;
}

const fetchArguments = (depth: number, wanted: WantedCommit[]) => [
  'fetch', '--quiet', '--no-tags', '--no-write-fetch-head', '--no-recurse-submodules', '--force',
  `--depth=${depth}`, '--filter=blob:none', 'origin',
  ...wanted.map(({ revision, ref }) => `${revision}:${ref}`),
];

/**
 * Fetches only the named commits with a bounded history depth, as commits and trees without file contents.
 * File contents are fetched later, only for the files a merge reads.
 */
export async function fetchCommits(path: string, remote: string, wanted: WantedCommit[], depth: number, signal?: AbortSignal): Promise<void> {
  await git(path, remote, fetchArguments(depth, wanted), 180_000, signal);
}

/** Ref that keeps the fetched tip of the tracked branch reachable. */
export const branchHeadRef = 'refs/imports/branch-head';

/** Fetches the tip of one branch as a single commit with its trees and no file contents, and returns its id. */
export async function fetchBranchHead(path: string, remote: string, branch: string): Promise<string> {
  await git(path, remote, [
    'fetch', '--quiet', '--no-tags', '--no-write-fetch-head', '--no-recurse-submodules', '--force',
    '--depth=1', '--filter=blob:none', 'origin', `refs/heads/${branch}:${branchHeadRef}`,
  ], 180_000);
  return (await git(path, undefined, ['rev-parse', '--verify', `${branchHeadRef}^{commit}`])).trim();
}

/** The revisions whose commit object is already stored locally. */
export async function presentCommits(path: string, revisions: string[]): Promise<Set<string>> {
  if (!revisions.length) return new Set();
  const stdout = await runGit(path, ['cat-file', '--batch-check=%(objectname) %(objecttype)'], { input: `${revisions.join('\n')}\n` });
  const present = new Set<string>();
  for (const line of stdout.toString('utf8').split('\n')) {
    const [id, type] = line.trim().split(' ');
    if (id && type === 'commit') present.add(id);
  }
  return present;
}

/**
 * Fetches the named commits in one `git fetch`, skipping those already stored; stored ones are only pinned to their refs.
 * Returns whether a fetch ran.
 */
export async function fetchMissingCommits(path: string, remote: string, wanted: WantedCommit[], depth: number): Promise<boolean> {
  const unique = [...new Map(wanted.map((item) => [item.ref, item])).values()];
  const present = await presentCommits(path, [...new Set(unique.map((item) => item.revision))]);
  const missing = unique.filter((item) => !present.has(item.revision));
  const stored = unique.filter((item) => present.has(item.revision));
  if (stored.length) {
    await runGit(path, ['update-ref', '--stdin'], { input: stored.map((item) => `update ${item.ref} ${item.revision}\n`).join('') });
  }
  if (!missing.length) return false;
  await fetchCommits(path, remote, missing, depth);
  return true;
}

export interface ChainCommit {
  sha: string;
  subject: string;
}

/** Follows first parents from a commit, newest first. */
export async function firstParentChain(path: string, revision: string, count: number, signal?: AbortSignal): Promise<ChainCommit[]> {
  const output = await git(path, undefined, ['log', '--first-parent', '-z', `--max-count=${count}`, '--format=%H%x1f%s', revision, '--'], 15_000, signal);
  return output
    .split('\0')
    .filter(Boolean)
    .map((record) => {
      const [sha, subject = ''] = record.split('\x1f');
      return { sha: sha.trim(), subject };
    });
}
