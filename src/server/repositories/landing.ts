import { StorageCapacityError } from '../capacity/index.ts';
import { GitPackLimitError, fetchCommits, fetchMissingCommits, firstParentChain, inspectLandedChanges } from '../git/index.ts';
import type { MergeBasis } from './catalog.ts';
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
  /** Replaces the default fetch of one pull request's commits, so a caller can fetch many pull requests together. */
  pin?: (request: PinRequest) => Promise<void>;
  /** Runs a fetch into the repository so it does not overlap other fetches into the same repository. */
  exclusive?: <T>(work: () => Promise<T>) => Promise<T>;
  /** Stops the GitHub calls and Git commands of this landing when aborted. */
  signal?: AbortSignal;
}

/** The two commits of one pull request that must be stored locally, and how much history to fetch. */
export interface PinRequest {
  number: number;
  before: string;
  landed: string;
  depth: number;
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

const packFailure = (number: number) => new ImportFailure('The commits for PR #' + number + ' exceeded the bounded Git fetch size.', false);
const fetchFailure = (number: number) => new ImportFailure(`The commits for PR #${number} could not be fetched.`, true);

/**
 * Stores the commits of many pull requests with one `git fetch` per history depth, reusing stored commits,
 * then checks that each range can be compared. A failed group is retried one pull request at a time so one
 * unfetchable commit does not hold back the rest. Returns the failure of each pull request that has one.
 */
export async function pinBatch(
  context: Pick<LandingContext, 'gitPath' | 'remote'>,
  requests: PinRequest[],
  onFetched?: () => Promise<void> | void,
): Promise<Map<number, ImportFailure>> {
  const failures = new Map<number, ImportFailure>();
  const wantedOf = (request: PinRequest) => [
    { revision: request.landed, ref: refs(request.number).landed },
    { revision: request.before, ref: refs(request.number).before },
  ];
  const fetchGroup = async (group: PinRequest[], depth: number) => {
    if (await fetchMissingCommits(context.gitPath, context.remote, group.flatMap(wantedOf), depth)) await onFetched?.();
  };
  const depths = [...new Set(requests.map((request) => request.depth))];
  for (const depth of depths) {
    const group = requests.filter((request) => request.depth === depth);
    try {
      await fetchGroup(group, depth);
    } catch (error) {
      if (error instanceof StorageCapacityError) throw error;
      if (error instanceof GitPackLimitError) {
        for (const request of group) failures.set(request.number, packFailure(request.number));
        continue;
      }
      if (group.length === 1) {
        failures.set(group[0].number, fetchFailure(group[0].number));
        continue;
      }
      let splitCapped = false;
      for (const request of group) {
        if (splitCapped) { failures.set(request.number, packFailure(request.number)); continue; }
        try {
          await fetchGroup([request], depth);
        } catch (error) {
          if (error instanceof StorageCapacityError) throw error;
          if (error instanceof GitPackLimitError) splitCapped = true;
          failures.set(request.number, splitCapped ? packFailure(request.number) : fetchFailure(request.number));
        }
      }
    }
  }
  for (const request of requests) {
    if (failures.has(request.number)) continue;
    try {
      await inspectLandedChanges(context.gitPath, request.before, request.landed);
    } catch {
      failures.set(request.number, fetchFailure(request.number));
    }
  }
  return failures;
}

async function pinOne(context: LandingContext, pull: { number: number }, before: string, landed: string, depth: number) {
  const request = { number: pull.number, before, landed, depth };
  if (context.pin) return context.pin(request);
  const failure = (await pinBatch(context, [request])).get(pull.number);
  if (failure) throw failure;
}

const sameSubjects = (a: string[], b: string[]) => a.length === b.length && a.every((subject, index) => subject === b[index]);

/**
 * Finds the revisions immediately before and after what a merged pull request landed.
 * A merge commit compares against its first parent, a squash or single commit against its parent, and a
 * rebased sequence against the parent of its first commit. Otherwise the submitted patch is used and labelled.
 */
export async function resolveLanding(context: LandingContext, listed: ListedPull | PullDetail): Promise<ResolvedLanding> {
  const { github, owner, name, signal } = context;
  const listedMerge = 'mergeCommitSha' in listed ? listed.mergeCommitSha : undefined;
  let detail: PullDetail | undefined = 'url' in listed ? listed : undefined;
  const load = async () => (detail ??= await github.pull(owner, name, listed.number, signal));
  const pull = { number: listed.number };

  const landed = listedMerge ?? ('mergeCommit' in listed ? listed.mergeCommit : undefined) ?? (await load()).mergeCommit;
  const proven = (before: string, basis: MergeBasis): ResolvedLanding => ({ before, landed: landed!, basis, status: 'ready' });

  if (landed) {
    const commit = await github.commit(owner, name, landed, signal);
    if (commit.parents.length === 2) {
      await pinOne(context, pull, commit.parents[0], landed, 1);
      return proven(commit.parents[0], 'merge-commit');
    }
    if (commit.parents.length === 1) {
      const [parent] = commit.parents;
      const commits = (await load()).commits;
      if (commits <= 1) {
        await pinOne(context, pull, parent, landed, 1);
        return proven(parent, 'squash');
      }
      if (commits <= maxRebaseCommits) {
        const count = commits;
        try {
          const fetch = () => fetchCommits(context.gitPath, context.remote, [{ revision: landed, ref: refs(pull.number).landed }], count + 1, signal);
          await (context.exclusive ? context.exclusive(fetch) : fetch());
        } catch (error) {
          if (error instanceof StorageCapacityError) throw error;
          if (error instanceof GitPackLimitError) throw packFailure(pull.number);
          throw new ImportFailure(`The commits for PR #${pull.number} could not be fetched.`, true);
        }
        const chain = await firstParentChain(context.gitPath, landed, count + 1, signal);
        const submitted = (await github.pullCommits(owner, name, pull.number, signal)).map((item) => item.subject);
        const rebased = chain.slice(0, count).reverse().map((item) => item.subject);
        if (chain.length === count + 1 && sameSubjects(rebased, submitted)) {
          await pinOne(context, pull, chain[count].sha, landed, count + 1);
          return proven(chain[count].sha, 'rebase');
        }
        if (chain[0]?.subject.endsWith(`(#${pull.number})`)) {
          await pinOne(context, pull, parent, landed, 1);
          return proven(parent, 'squash');
        }
      }
    }
  }

  const baseSha = listed.baseSha ?? (await load()).baseSha;
  const headSha = listed.headSha ?? (await load()).headSha;
  await pinOne(context, pull, baseSha, headSha, 1);
  return { before: baseSha, landed: headSha, basis: 'submitted-patch', status: 'partial', label: submittedPatchLabel };
}
