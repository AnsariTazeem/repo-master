import { type ChangedPath, inspectLandedChanges, runGit } from '../git/index.ts';
import { prepareMergeBlobs, skipDetail, skippedFile } from './merge-blobs.ts';

export interface PatchLine {
  kind: 'context' | 'add' | 'remove';
  /** Line number in the before revision; null for added lines. */
  oldLine: number | null;
  /** Line number in the landed revision; null for removed lines. */
  newLine: number | null;
  text: string;
  /** True when the file has no trailing newline after this line. */
  noNewline?: boolean;
}

export interface PatchHunk {
  oldStart: number;
  oldLines: number;
  newStart: number;
  newLines: number;
  /** Text after the second `@@`, usually the enclosing function. */
  section: string;
  lines: PatchLine[];
}

export const defaultPatchLimit = 512 * 1024;

export type FilePatch =
  | { state: 'available'; status: ChangedPath['status']; hunks: PatchHunk[] }
  | { state: 'binary'; status: ChangedPath['status']; reason: string; sizes: { before?: number; after?: number } }
  | { state: 'missing' | 'oversized' | 'unavailable'; status?: ChangedPath['status']; reason: string }
  | { state: 'not-changed' };

const hunkHeader = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@ ?(.*)$/;

export function parseHunks(patch: string): PatchHunk[] {
  const hunks: PatchHunk[] = [];
  let hunk: PatchHunk | undefined;
  let oldLine = 0;
  let newLine = 0;

  for (const raw of patch.split('\n')) {
    const header = hunkHeader.exec(raw);
    if (header) {
      hunk = {
        oldStart: Number(header[1]),
        oldLines: header[2] === undefined ? 1 : Number(header[2]),
        newStart: Number(header[3]),
        newLines: header[4] === undefined ? 1 : Number(header[4]),
        section: header[5],
        lines: [],
      };
      oldLine = hunk.oldStart;
      newLine = hunk.newStart;
      hunks.push(hunk);
      continue;
    }
    if (!hunk) continue;

    const marker = raw[0];
    const text = raw.slice(1);
    if (marker === ' ') hunk.lines.push({ kind: 'context', oldLine: oldLine++, newLine: newLine++, text });
    else if (marker === '+') hunk.lines.push({ kind: 'add', oldLine: null, newLine: newLine++, text });
    else if (marker === '-') hunk.lines.push({ kind: 'remove', oldLine: oldLine++, newLine: null, text });
    else if (marker === '\\') {
      const last = hunk.lines.at(-1);
      if (last) last.noNewline = true;
    } else if (raw.startsWith('diff --git ')) hunk = undefined;
  }
  return hunks;
}

/**
 * Reads the unified hunks for one changed path between the pinned revisions.
 * Returns `not-changed` when the path is not part of the landed change.
 */
export async function readFilePatch(
  repository: string,
  before: string,
  landed: string,
  path: string,
  { maxBytes = defaultPatchLimit }: { maxBytes?: number } = {},
): Promise<FilePatch> {
  let changed: ChangedPath | undefined;
  try {
    changed = (await inspectLandedChanges(repository, before, landed)).files.find((file) => file.path === path);
  } catch {
    return { state: 'unavailable', reason: 'The pinned revisions could not be read from the local Git data.' };
  }
  if (!changed) return { state: 'not-changed' };
  const { status } = changed;
  const blobs = await prepareMergeBlobs(repository, { before, landed }).catch(() => undefined);

  let output: Buffer;
  try {
    output = await runGit(
      repository,
      [
        'diff', '--no-ext-diff', '--no-textconv', '--no-renames', '--ignore-submodules=none',
        '--no-color', '--unified=3', before, landed, '--', path,
      ],
      { maxBuffer: maxBytes },
    );
  } catch (error) {
    const code = (error as { code?: unknown }).code;
    if (code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') {
      return { state: 'oversized', status, reason: `The patch is larger than ${maxBytes} bytes and is not shown.` };
    }
    if (typeof code === 'number') {
      const skipped = skippedFile(blobs, landed, path) ?? skippedFile(blobs, before, path);
      if (blobs && skipped) return { state: 'missing', status, reason: skipDetail(blobs, skipped.reason) };
      return { state: 'missing', status, reason: 'A file version needed for this patch is missing from the local Git data.' };
    }
    return { state: 'unavailable', status, reason: 'The patch could not be read from the local Git data.' };
  }

  const patch = new TextDecoder('utf-8').decode(output);
  if (/^Binary files .* differ$/m.test(patch) && !patch.includes('\n@@ ')) {
    const size = async (commit: string, present: boolean) => {
      if (!present) return undefined;
      try {
        const bytes = Number((await runGit(repository, ['cat-file', '-s', `${commit}:${path}`])).toString('utf8').trim());
        return Number.isFinite(bytes) ? bytes : undefined;
      } catch {
        return undefined;
      }
    };
    const sizes = { before: await size(before, status !== 'A'), after: await size(landed, status !== 'D') };
    return { state: 'binary', status, reason: 'This file is binary, so no text patch is shown.', sizes };
  }
  return { state: 'available', status, hunks: parseHunks(patch) };
}
