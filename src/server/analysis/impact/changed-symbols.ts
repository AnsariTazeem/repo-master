import type { PatchHunk } from '../../merges/index.ts';
import type { GraphNode } from '../../indexing/index.ts';

/** Identifies one hunk of the landed patch. */
export interface HunkRef {
  oldStart: number;
  oldLines: number;
  newStart: number;
  newLines: number;
}

/** First actual edited line on each side, not a hunk header or a context line. */
export interface ChangedLines {
  before?: number;
  after?: number;
}

export interface ChangedSymbol {
  node: GraphNode;
  /** `after` symbols exist in the landed revision; `before` symbols were removed by the merge. */
  side: 'after' | 'before';
  hunks: HunkRef[];
  lines: ChangedLines;
}

export interface MappedHunks {
  symbols: ChangedSymbol[];
  /** Hunks with changed lines that no indexed symbol spans, such as top-level statements. */
  unassigned: HunkRef[];
  unassignedLines: ChangedLines;
}

const hunkRef = ({ oldStart, oldLines, newStart, newLines }: PatchHunk): HunkRef => ({ oldStart, oldLines, newStart, newLines });

const isSymbol = (node: GraphNode) => node.kind !== 'file' && node.span !== undefined;

const covering = (nodes: GraphNode[], line: number) =>
  nodes.filter((node) => node.span!.startLine <= line && line <= node.span!.endLine);

/**
 * Maps the changed lines of each hunk to the symbols whose spans overlap them. Added lines are
 * matched against landed-revision symbols and removed lines against before-revision symbols.
 * A symbol hit only through removed lines that still exists after the merge is reported from the landed revision.
 */
export function mapHunksToSymbols(
  hunks: readonly PatchHunk[],
  revisions: { after: readonly GraphNode[]; before: readonly GraphNode[] },
): MappedHunks {
  const after = revisions.after.filter(isSymbol);
  const before = revisions.before.filter(isSymbol);
  const landed = new Map(after.map((node) => [node.id, node]));
  const found = new Map<string, ChangedSymbol>();
  const unassigned: HunkRef[] = [];

  const unassignedLines: ChangedLines = {};

  const record = (node: GraphNode, side: ChangedSymbol['side'], ref: HunkRef, lineSide: 'before' | 'after', number: number) => {
    let entry = found.get(node.id);
    if (!entry) {
      entry = { node, side, hunks: [], lines: {} };
      found.set(node.id, entry);
    }
    // A surviving symbol can have only deleted lines. Pin those to their original revision.
    entry.lines[lineSide] ??= number;
    if (!entry.hunks.some((known) => known.oldStart === ref.oldStart && known.newStart === ref.newStart)) entry.hunks.push(ref);
  };

  for (const hunk of hunks) {
    const ref = hunkRef(hunk);
    let covered = true;
    for (const line of hunk.lines) {
      if (line.kind === 'context') continue;
      const hits =
        line.kind === 'add'
          ? covering(after, line.newLine!).map((node) => ({ node, side: 'after' as const }))
          : covering(before, line.oldLine!).map((node) => {
              const current = landed.get(node.id);
              return current ? { node: current, side: 'after' as const } : { node, side: 'before' as const };
            });
      const lineSide = line.kind === 'add' ? 'after' : 'before';
      const number = line.kind === 'add' ? line.newLine! : line.oldLine!;
      if (!hits.length) {
        covered = false;
        unassignedLines[lineSide] ??= number;
      }
      for (const hit of hits) record(hit.node, hit.side, ref, lineSide, number);
    }
    if (!covered) unassigned.push(ref);
  }

  const symbols = [...found.values()].sort((left, right) =>
    left.node.id < right.node.id ? -1 : left.node.id > right.node.id ? 1 : 0,
  );
  return { symbols, unassigned, unassignedLines };
}
