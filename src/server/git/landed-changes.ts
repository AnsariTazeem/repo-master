import { commitPattern, requireCommit, runGit } from './run-git.ts';

async function readGit(repository: string, args: string[]): Promise<string> {
  const stdout = await runGit(repository, args);
  return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(stdout);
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
