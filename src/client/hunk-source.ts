import type { FilePatchResponse, MergeRecord, RepositorySummary } from './api.ts';
import { isPinnedRevision } from './impact-proof.ts';
import { pinnedSourceUrl } from './map-source.ts';

type AvailablePatch = Extract<FilePatchResponse, { state: 'available' }>;
type SourceLink = { label: string; href: string; start: number; end: number };

/** The current hunk's actual numbered rows, on the exact returned comparison. */
export function hunkSourceLinks(
  repository: Pick<RepositorySummary, 'id' | 'owner' | 'name'>,
  merge: Pick<MergeRecord, 'number' | 'before' | 'landed' | 'basis'>,
  path: string,
  patch: AvailablePatch,
  active: number,
): SourceLink[] {
  if (patch.repository !== repository.id || patch.merge !== merge.number || patch.path !== path ||
      patch.comparison?.before !== merge.before || patch.comparison?.landed !== merge.landed ||
      !isPinnedRevision(merge.before) || !isPinnedRevision(merge.landed) || merge.before === merge.landed ||
      patch.status === 'T') return [];
  const hunk = patch.hunks[active];
  if (!hunk?.lines.length) return [];
  // Gitlink hunks describe linked commits, not lines in a source file.
  if (hunk.lines.every(line => /^Subproject commit (?:[a-f0-9]{40}|[a-f0-9]{64})(?:-dirty)?$/.test(line.text))) return [];

  const submitted = merge.basis === 'submitted-patch';
  const links: SourceLink[] = [];
  const addSide = (label: string, revision: string, start: number, count: number, side: 'oldLine' | 'newLine') => {
    if (!Number.isSafeInteger(start) || start < 1 || !Number.isSafeInteger(count) || count < 1) return;
    const end = start + count - 1;
    if (!Number.isSafeInteger(end)) return;
    const numbers = hunk.lines.map(line => line[side]).filter(number => number !== null);
    if (numbers.length !== count || !numbers.every((number, index) => number === start + index)) return;
    const url = pinnedSourceUrl(repository, revision, path);
    if (url) links.push({ label, href: url + '#L' + start + (end > start ? '-L' + end : ''), start, end });
  };
  if (patch.status !== 'A') addSide(submitted ? 'Submitted base' : 'Before', merge.before, hunk.oldStart, hunk.oldLines, 'oldLine');
  if (patch.status !== 'D') addSide(submitted ? 'Submitted head' : 'Landed', merge.landed, hunk.newStart, hunk.newLines, 'newLine');
  return links;
}
