import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import { registerLocalGitCheckout } from '../../src/server/git/public-fetch-policy.ts';

const env = { ...process.env, GIT_CONFIG_COUNT: '0', GIT_NO_LAZY_FETCH: '1' };
export const gitIn = (dir: string, ...args: string[]) => execFileSync('git', ['-C', dir, ...args], { encoding: 'utf8', env }).trim();

/** A source repository that serves single objects and blob filters, like a hosted remote. */
export function createSourceRepository(prefix = 'repo-master-source-') {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  gitIn(dir, 'init', '--quiet', '--initial-branch=main');
  for (const [key, value] of [
    ['user.name', 'Fixture'],
    ['user.email', 'fixture@example.invalid'],
    ['commit.gpgsign', 'false'],
    ['uploadpack.allowFilter', 'true'],
    ['uploadpack.allowAnySHA1InWant', 'true'],
  ]) gitIn(dir, 'config', key, value);
  const commit = (files: Record<string, string | Buffer | null>, subject = 'Change') => {
    for (const [path, content] of Object.entries(files)) {
      if (content === null) rmSync(join(dir, path));
      else {
        mkdirSync(dirname(join(dir, path)), { recursive: true });
        writeFileSync(join(dir, path), content);
      }
    }
    gitIn(dir, 'add', '--all');
    gitIn(dir, 'commit', '--quiet', '--allow-empty', '-m', subject);
    return gitIn(dir, 'rev-parse', 'HEAD');
  };
  return { dir, commit, remove: () => rmSync(dir, { recursive: true, force: true }) };
}

/** A bare repository holding the given commits without file contents, with `origin` pointing at `remote`. */
export function createBloblessCopy(remote: string, commits: string[], destination?: string) {
  const root = destination === undefined ? mkdtempSync(join(tmpdir(), 'repo-master-blobless-')) : dirname(destination);
  const path = destination ?? join(root, 'repo.git');
  mkdirSync(root, { recursive: true });
  gitIn(root, 'init', '--quiet', '--bare', path);
  gitIn(path, 'config', 'remote.origin.url', remote);
  gitIn(path, '-c', 'protocol.file.allow=always', 'fetch', '--quiet', '--no-tags', '--depth=1', '--filter=blob:none', 'origin',
    ...commits.map((commit, index) => `${commit}:refs/pinned/${index}`));
  const release = registerLocalGitCheckout(path);
  return { path, remove: () => { release(); rmSync(destination === undefined ? root : path, { recursive: true, force: true }); } };
}

/** Blob IDs that the trees of the given commits reference but the repository does not store. */
export const missingBlobs = (path: string, ...commits: string[]) =>
  commits
    .flatMap((commit) => gitIn(path, 'rev-list', '--objects', '--missing=print', `${commit}^{tree}`).split('\n'))
    .filter((line) => line.startsWith('?'))
    .map((line) => line.slice(1));

/** A file of `size` bytes of text that does not compress away. */
export function largeText(seed: number, size: number) {
  let state = seed * 2654435761 + 1;
  let text = '';
  while (text.length < size) {
    state = (state * 1103515245 + 12345) % 2147483648;
    text += state.toString(36);
  }
  return `${text.slice(0, size - 1)}\n`;
}
