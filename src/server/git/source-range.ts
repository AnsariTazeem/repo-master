import { commitPattern, requireCommit, runGit } from './run-git.ts';

export const maxSourceLines = 400;
const maxBlobBytes = 4 * 1024 * 1024;

export type SourceRangeResult =
  | { state: 'ok'; lines: { number: number; text: string }[]; totalLines: number }
  | { state: 'invalid' | 'not-found' | 'binary' | 'too-large'; error: string };

/** A repository-relative path made of plain segments; no absolute paths, `.` or `..`. */
export function isTreePath(path: string): boolean {
  if (!path || path.includes('\0') || path.includes('\\') || path.startsWith('/')) return false;
  return path.split('/').every((segment) => segment !== '' && segment !== '.' && segment !== '..');
}

const parseLine = (value: string | undefined) => (value && /^[1-9]\d{0,8}$/.test(value) ? Number(value) : undefined);

export function parseRange(startText?: string, endText?: string) {
  const start = parseLine(startText);
  const end = parseLine(endText);
  if (!start || !end || end < start) return undefined;
  if (end - start + 1 > maxSourceLines) return undefined;
  return { start, end };
}

export async function readSourceRange(
  repository: string,
  revision: string,
  path: string,
  start: number,
  end: number,
): Promise<SourceRangeResult> {
  if (!commitPattern.test(revision)) {
    return { state: 'invalid', error: 'The revision must be a full lowercase commit ID' };
  }
  try {
    await requireCommit(repository, revision);
  } catch {
    return { state: 'not-found', error: 'The revision is not a commit in this repository' };
  }

  const object = `${revision}:${path}`;
  // The tree entry gives the type without reading the file, whose contents may not be stored locally.
  let entry: string;
  try {
    entry = (await runGit(repository, ['ls-tree', '-z', '--full-tree', revision, '--', path])).toString('utf8');
  } catch {
    return { state: 'not-found', error: 'The path does not exist at this revision' };
  }
  const tab = entry.indexOf('\t');
  if (tab < 0 || entry.slice(tab + 1).replace(/\0$/, '') !== path) {
    return { state: 'not-found', error: 'The path does not exist at this revision' };
  }
  if (entry.slice(0, tab).split(' ')[1] !== 'blob') return { state: 'invalid', error: 'The path is not a file' };

  let content: Buffer;
  try {
    content = await runGit(repository, ['cat-file', 'blob', object], { maxBuffer: maxBlobBytes });
  } catch (error) {
    if ((error as { code?: unknown }).code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') {
      return { state: 'too-large', error: 'The file is too large to read lines from' };
    }
    return { state: 'not-found', error: 'The file contents are not available' };
  }
  if (content.includes(0)) return { state: 'binary', error: 'The file is binary' };

  const all = new TextDecoder('utf-8').decode(content).split('\n');
  if (all.at(-1) === '') all.pop();
  if (start > all.length) return { state: 'invalid', error: `The file has only ${all.length} lines` };

  return {
    state: 'ok',
    totalLines: all.length,
    lines: all.slice(start - 1, end).map((text, index) => ({ number: start + index, text })),
  };
}
