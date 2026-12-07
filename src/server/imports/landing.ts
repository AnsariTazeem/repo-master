import { fetchCommits, firstParentChain } from '../git/fetch.ts';
import { inspectLandedChanges } from '../git/landed-changes.ts';
import type { MergeBasis } from '../merges/catalog.ts';
import type { GithubClient, MergedPull, PullDetail } from './github.ts';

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

/** A pull request as listed; fields the list lacks are read from the pull request itself only when needed. */
export type ListedPull = MergedPull & Partial<Pick<PullDetail, 'commits' | 'mergeCommit'>>;

async function pin(context: LandingContext, pull: { number: number }, before: string, landed: string, depth: number) {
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
export async function resolveLanding(context: LandingContext, listed: ListedPull | PullDetail): Promise<ResolvedLanding> {
  const { github, owner, name } = context;
  const listedMerge = 'mergeCommitSha' in listed ? listed.mergeCommitSha : undefined;
  let detail: PullDetail | undefined = 'url' in listed ? listed : undefined;
  const load = async () => (detail ??= await github.pull(owner, name, listed.number));
  const pull = { number: listed.number };

  const landed = listedMerge ?? ('mergeCommit' in listed ? listed.mergeCommit : undefined) ?? (await load()).mergeCommit;
  const proven = (before: string, basis: MergeBasis): ResolvedLanding => ({ before, landed: landed!, basis, status: 'ready' });

  if (landed) {
    const commit = await github.commit(owner, name, landed);
    if (commit.parents.length === 2) {
      await pin(context, pull, commit.parents[0], landed, 1);
      return proven(commit.parents[0], 'merge-commit');
    }
    if (commit.parents.length === 1) {
      const [parent] = commit.parents;
      const commits = (await load()).commits;
      if (commits <= 1) {
        await pin(context, pull, parent, landed, 1);
        return proven(parent, 'squash');
      }
      if (commits <= maxRebaseCommits) {
        const count = commits;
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

  const baseSha = listed.baseSha ?? (await load()).baseSha;
  const headSha = listed.headSha ?? (await load()).headSha;
  await pin(context, pull, baseSha, headSha, 1);
  return { before: baseSha, landed: headSha, basis: 'submitted-patch', status: 'partial', label: submittedPatchLabel };
}
