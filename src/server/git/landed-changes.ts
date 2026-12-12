import { commitPattern, decode, requireCommit, runGit } from './run-git.ts';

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

  const diff = decode(await runGit(repository, [
    'diff', '--no-ext-diff', '--no-textconv', '--no-renames', '--ignore-submodules=none',
    '--name-status', '-z', before, landed, '--',
  ]));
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

/** Lines added and removed across a landed range; binary files count as zero. */
export async function countLandedLines(repository: string, before: string, landed: string) {
  if (!commitPattern.test(before) || !commitPattern.test(landed)) {
    throw new Error('Before and landed revisions must be full lowercase Git commit IDs');
  }
  const output = decode(await runGit(repository, [
    'diff', '--no-ext-diff', '--no-textconv', '--no-renames', '--ignore-submodules=none', '--numstat', before, landed, '--',
  ]));
  let additions = 0;
  let deletions = 0;
  for (const line of output.split('\n')) {
    const [added, removed] = line.split('\t');
    if (/^\d+$/.test(added ?? '')) additions += Number(added);
    if (/^\d+$/.test(removed ?? '')) deletions += Number(removed);
  }
  return { additions, deletions };
}

/** Lines added and removed per path across a landed range; binary files count as zero. */
export async function countLandedLinesByPath(repository: string, before: string, landed: string) {
  if (!commitPattern.test(before) || !commitPattern.test(landed)) {
    throw new Error('Before and landed revisions must be full lowercase Git commit IDs');
  }
  const output = decode(await runGit(repository, [
    'diff', '--no-ext-diff', '--no-textconv', '--no-renames', '--ignore-submodules=none', '--numstat', '-z', before, landed, '--',
  ]));
  const counts: Record<string, { added: number; removed: number }> = {};
  for (const record of output.split('\0')) {
    const match = /^(\d+|-)\t(\d+|-)\t(.+)$/s.exec(record);
    if (!match) continue;
    counts[match[3]] = { added: Number(match[1]) || 0, removed: Number(match[2]) || 0 };
  }
  return counts;
}
