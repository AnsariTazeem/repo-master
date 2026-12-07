import { fetchCommits, firstParentChain } from '../git/fetch.ts';
import { inspectLandedChanges } from '../git/landed-changes.ts';
import type { MergeBasis } from '../merges/catalog.ts';
import type { GithubClient, PullDetail } from './github.ts';

/** A failure while importing one merged pull request. */
export class ImportFailure extends Error {
  readonly retryable: boolean;
  constructor(message: string, retryable: boolean) {
    super(message);
    this.retryable = retryable;
  }
}

export interface ResolvedLanding {
  before: string;
  landed: string;
  basis: MergeBasis;
  /** `partial` when the landed range could not be proven. */
  status: 'ready' | 'partial';
  label?: string;
}

export interface LandingContext {
  github: GithubClient;
  owner: string;
  name: string;
  /** Bare repository that receives the fetched commits. */
  gitPath: string;
  remote: string;
}

/** Longest rebased sequence that is followed in local history. */
export const maxRebaseCommits = 100;

export const submittedPatchLabel = 'Submitted patch: the landed range could not be proven';

const refs = (number: number) => ({
  before: `refs/imports/pull-${number}/before`,
  landed: `refs/imports/pull-${number}/landed`,
});

async function pin(context: LandingContext, pull: PullDetail, before: string, landed: string, depth: number) {
  try {
    const names = refs(pull.number);
    await fetchCommits(context.gitPath, context.remote, [{ revision: landed, ref: names.landed }, { revision: before, ref: names.before }], depth);
    await inspectLandedChanges(context.gitPath, before, landed);
  } catch {
    throw new ImportFailure(`The commits for PR #${pull.number} could not be fetched.`, true);
  }
}

const sameSubjects = (a: string[], b: string[]) => a.length === b.length && a.every((subject, index) => subject === b[index]);

/**
 * Finds the revisions immediately before and after what a merged pull request landed.
 * A merge commit compares against its first parent, a squash or single commit against its parent, and a
 * rebased sequence against the parent of its first commit. Otherwise the submitted patch is used and labelled.
 */
export async function resolveLanding(context: LandingContext, pull: PullDetail): Promise<ResolvedLanding> {
  const { github, owner, name } = context;
  const landed = pull.mergeCommit;
  const proven = (before: string, basis: MergeBasis): ResolvedLanding => ({ before, landed: landed!, basis, status: 'ready' });

  if (landed) {
    const commit = await github.commit(owner, name, landed);
    if (commit.parents.length === 2) {
      await pin(context, pull, commit.parents[0], landed, 1);
      return proven(commit.parents[0], 'merge-commit');
    }
    if (commit.parents.length === 1) {
      const [parent] = commit.parents;
      if (pull.commits <= 1) {
        await pin(context, pull, parent, landed, 1);
        return proven(parent, 'squash');
      }
      if (pull.commits <= maxRebaseCommits) {
        const count = pull.commits;
        try {
          await fetchCommits(context.gitPath, context.remote, [{ revision: landed, ref: refs(pull.number).landed }], count + 1);
        } catch {
          throw new ImportFailure(`The commits for PR #${pull.number} could not be fetched.`, true);
        }
        const chain = await firstParentChain(context.gitPath, landed, count + 1);
        const submitted = (await github.pullCommits(owner, name, pull.number)).map((item) => item.subject);
        const rebased = chain.slice(0, count).reverse().map((item) => item.subject);
        if (chain.length === count + 1 && sameSubjects(rebased, submitted)) {
          await pin(context, pull, chain[count].sha, landed, count + 1);
          return proven(chain[count].sha, 'rebase');
        }
        if (chain[0]?.subject.endsWith(`(#${pull.number})`)) {
          await pin(context, pull, parent, landed, 1);
          return proven(parent, 'squash');
        }
      }
    }
  }

  await pin(context, pull, pull.baseSha, pull.headSha, 1);
  return { before: pull.baseSha, landed: pull.headSha, basis: 'submitted-patch', status: 'partial', label: submittedPatchLabel };
}
