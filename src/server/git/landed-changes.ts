import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const exec = promisify(execFile);
const commitPattern = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;

async function readGit(repository: string, args: string[]): Promise<string> {
  const { stdout } = await exec('git', ['-C', repository, ...args], {
    encoding: 'buffer',
    env: { ...process.env, GIT_NO_REPLACE_OBJECTS: '1', GIT_NO_LAZY_FETCH: '1' },
    maxBuffer: 8 * 1024 * 1024,
    timeout: 15_000,
  });
  return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(stdout);
}

async function requireCommit(repository: string, revision: string): Promise<void> {
  const actual = await readGit(repository, ['cat-file', '-t', revision]);
  if (actual.trim() !== 'commit') throw new Error(`Object ${revision} is not a Git commit`);
}

export interface ChangedPath {
  status: 'A' | 'D' | 'M' | 'T';
  path: string;
}

export async function inspectLandedChanges(repository: string, before: string, landed: string) {
  if (!commitPattern.test(before) || !commitPattern.test(landed)) {
    throw new Error('Before and landed revisions must be full lowercase Git commit IDs');
  }

  await requireCommit(repository, before);
  await requireCommit(repository, landed);

  const diff = await readGit(repository, [
    'diff', '--no-ext-diff', '--no-textconv', '--no-renames', '--ignore-submodules=none',
    '--name-status', '-z', before, landed, '--',
  ]);
  const files: ChangedPath[] = [];

  if (diff) {
    const fields = diff.split('\0');
    if (fields.pop() !== '' || fields.length % 2 !== 0) {
      throw new Error('Git did not return a complete changed-path inventory');
    }

    for (let index = 0; index < fields.length; index += 2) {
      const [status, path] = [fields[index], fields[index + 1]];
      if ((status !== 'A' && status !== 'D' && status !== 'M' && status !== 'T') || !path) {
        throw new Error('Git returned an unsupported change record');
      }
      files.push({ status, path });
    }
  }

  return { before, landed, files };
}
