import { StorageCapacityError } from '../capacity/index.ts';
import { commitPattern, runGit } from '../git/index.ts';
import { rawCommitParentMap } from './raw-parents.ts';

/** Bound proof work to one small local history window. Failure means unknown, not unrelated. */
export const maxSubmittedAncestryDepth = 32;
const maxProofCommits = 256;

/**
 * Native, exact three-dot branch point proof. Git may hide real parent edges at
 * shallow boundaries; its merge-base is merely a candidate until raw ancestry
 * establishes reachability and the candidate dominates every common ancestor.
 * No lazy fetch, timestamp heuristic, or server hint is used to prove it.
 */
export async function proveSubmittedBase(gitPath: string, base: string, head: string, signal?: AbortSignal): Promise<string | undefined> {
  if (!commitPattern.test(base) || !commitPattern.test(head) || base.length !== head.length) return;
  try {
    const candidate = (await runGit(gitPath, ['merge-base', '--all', base, head], {
      signal, maxBuffer: 4096, timeout: 5000,
    })).toString('latin1').trim();
    if (!commitPattern.test(candidate) || candidate.length !== head.length) return;
    const text = (await runGit(gitPath, ['rev-list', '--max-count=' + (maxProofCommits + 1), base, head, '--not', candidate, '--'], {
      signal, maxBuffer: (maxProofCommits + 1) * 66, timeout: 5000,
    })).toString('latin1').trim();
    const revisions = text ? text.split('\n') : [];
    if (revisions.length > maxProofCommits || revisions.some(id => !commitPattern.test(id) || id.length !== head.length || id === candidate) ||
        new Set(revisions).size !== revisions.length) return;
    // Verify exact raw headers for the complete bounded exclusive candidate set.
    const parents = await rawCommitParentMap(gitPath, [...revisions, candidate], signal);
    const walk = (tip: string) => {
      let complete = true, reached = false;
      const visited = new Set<string>();
      const queue = [tip];
      for (let i = 0; i < queue.length; i++) {
        const id = queue[i];
        if (id === candidate) { reached = true; continue; }
        if (visited.has(id)) continue;
        visited.add(id);
        const edges = parents.get(id);
        if (!edges) { complete = false; continue; }
        queue.push(...edges);
      }
      return { complete, reached, visited };
    };
    const left = walk(base), right = walk(head);
    if (!left.reached || !right.reached) return;
    // A tip proven reachable from the other tip dominates all common ancestors.
    if (candidate === base || candidate === head) return candidate;
    // For divergence, every route outside the candidate's ancestry must be
    // closed. Missing parents and additional possible common ancestors fail closed.
    if (!left.complete || !right.complete ||
        [...left.visited].some(id => right.visited.has(id))) return;
    return candidate;
  } catch (error) {
    if (signal?.aborted || error instanceof StorageCapacityError) throw error;
    return;
  }
}
