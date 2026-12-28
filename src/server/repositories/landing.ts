import { StorageCapacityError } from '../capacity/index.ts';
import { GitPackLimitError, commitPattern, runGit, fetchCommits, fetchMissingCommits, firstParentChain, inspectLandedChanges } from '../git/index.ts';
import { maxSubmittedAncestryDepth, proveSubmittedBase } from './submitted-base.ts';
import { rawCommitParents } from './raw-parents.ts';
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
  basis?: MergeBasis;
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
export interface PinRequest extends ResolvedLanding {
  number: number;
  depth: number;
  /** First commit in a proposed rebased sequence. */
  sequenceStart?: string;
  submittedCount?: number;
  submitted?: { before: string; landed: string };
}

/** Longest rebased sequence that is followed in local history. */
export const maxRebaseCommits = 100;

export const firstParentLabel = 'Landed first-parent comparison; merge method unverified';
export const orderedSequenceLabel = 'Landed range matches the submitted commits in order; merge method unverified';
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
  context: Pick<LandingContext, 'gitPath' | 'remote' | 'signal'>,
  requests: PinRequest[],
  onFetched?: () => Promise<void> | void,
): Promise<{ failures: Map<number, ImportFailure>; verified: Map<number, ResolvedLanding> }> {
  const failures = new Map<number, ImportFailure>();
  const verified = new Map<number, ResolvedLanding>();
  // Each PR gets just its bounded landed and before pins. Provider parents are hints, not fetch targets.
  type Want = { revision: string; ref: string };
  const acquire = async (items: PinRequest[], wanted: (r: PinRequest) => Want[], depth: number, deepen = false) => {
    if (!items.length) return;
    const fetch = async (batch: PinRequest[]) => {
      context.signal?.throwIfAborted();
      const pins = batch.flatMap(wanted);
      if (deepen) {
        await fetchCommits(context.gitPath, context.remote, pins, depth, context.signal);
        await onFetched?.();
      } else if (await fetchMissingCommits(context.gitPath, context.remote, pins, depth)) await onFetched?.();
    };
    try {
      await fetch(items);
    } catch (error) {
      if (error instanceof StorageCapacityError || context.signal?.aborted) throw error;
      if (error instanceof GitPackLimitError || items.length === 1 || deepen) {
        for (const item of items) failures.set(item.number, error instanceof GitPackLimitError ? packFailure(item.number) : fetchFailure(item.number));
        return;
      }
      let capped = false;
      for (const item of items) {
        if (capped) { failures.set(item.number, packFailure(item.number)); continue; }
        try { await fetch([item]); }
        catch (error) {
          if (error instanceof StorageCapacityError || context.signal?.aborted) throw error;
          capped = error instanceof GitPackLimitError;
          failures.set(item.number, capped ? packFailure(item.number) : fetchFailure(item.number));
        }
      }
    }
  };
  const unprovenSubmitted = () => new ImportFailure('The submitted comparison is unavailable because its common ancestor could not be verified.', false);
  const provisional = new Map<number, ResolvedLanding>();
  const missingSubmitted = () => new ImportFailure('The full landed range could not be verified and the submitted comparison is unavailable.', false);
  const headers = new Map<string, Promise<string[]>>();
  const parentsOf = (revision: string) => {
    let parents = headers.get(revision);
    if (!parents) { parents = rawCommitParents(context.gitPath, revision, context.signal); headers.set(revision, parents); }
    return parents;
  };
  for (const depth of new Set(requests.map(r => r.depth))) {
    const group = requests.filter(r => r.depth === depth);
    await acquire(group, r => [{ revision: r.landed, ref: refs(r.number).landed }], depth);
    for (const request of group) {
      if (failures.has(request.number)) continue;
      try {
        const { number, depth: _depth, sequenceStart, submittedCount, submitted, ...proposal } = request;
        let result: ResolvedLanding = proposal;
        if (request.status === 'ready') {
          const parents = await parentsOf(request.landed);
          if (!parents.length) throw new Error('The landed commit has no parent.');
          if (parents.length === 2) {
            result = { before: parents[0], landed: request.landed, basis: 'merge-commit', status: 'ready' };
          } else if (request.basis === 'rebase') {
            const first = sequenceStart && await parentsOf(sequenceStart);
            if (!first || first.length !== 1 || first[0] !== request.before) throw new Error('Unverified rebased range.');
            result = { before: request.before, landed: request.landed, status: 'ready', label: orderedSequenceLabel };
          } else {
            if (submittedCount === 1) {
              result = { before: parents[0], landed: request.landed, status: 'ready', label: firstParentLabel };
            } else {
              // Existing consumers reserve 'partial' for a real submitted patch. Never
              // put a native one-step comparison behind that public status.
              if (!submitted || !commitPattern.test(submitted.before) || !commitPattern.test(submitted.landed)) throw missingSubmitted();
              result = { ...submitted, basis: 'submitted-patch', status: 'partial', label: submittedPatchLabel };
            }
          }
        }
        provisional.set(number, result);
      } catch (error) {
        if (context.signal?.aborted || error instanceof StorageCapacityError) throw error;
        failures.set(request.number, error instanceof ImportFailure ? error : new ImportFailure('The exact landed parent could not be verified locally.', true));
      }
    }
    const candidates = group.filter(r => provisional.has(r.number));
    // No need to deepen a before pin: only its tree participates in the diff.
    await acquire(candidates, r => {
      const range = provisional.get(r.number)!;
      const pin = refs(r.number);
      return [
        { revision: range.before, ref: pin.before },
        ...(range.landed === r.landed ? [] : [{ revision: range.landed, ref: pin.landed }]),
      ];
    }, 1);
    // Submitted PR semantics are three-dot, not the difference from a possibly
    // advanced base tip. Prove the exact common ancestor locally. If the initial
    // shallow pins lack evidence, perform at most one bounded depth expansion of
    // the originally authorized submitted tips, not an unrestricted clone.
    const submittedCandidates = candidates.filter(r => !failures.has(r.number) && provisional.get(r.number)!.status === 'partial');
    const proved = new Map<number, string>();
    const prove = async (r: PinRequest) => {
      const range = provisional.get(r.number)!;
      const fork = await proveSubmittedBase(context.gitPath, range.before, range.landed, context.signal);
      if (fork) proved.set(r.number, fork);
    };
    for (const r of submittedCandidates) await prove(r);
    const deepen = submittedCandidates.filter(r => !proved.has(r.number));
    await acquire(deepen, r => {
      const range = provisional.get(r.number)!;
      const pin = refs(r.number);
      return [{ revision: range.before, ref: pin.before }, { revision: range.landed, ref: pin.landed }];
    }, maxSubmittedAncestryDepth, true);
    for (const r of deepen) {
      // Failed transport is not evidence of insufficient history. Keep its
      // bounded retry policy; only completed expansion may exhaust the proof.
      if (!failures.has(r.number)) await prove(r);
    }
    for (const r of submittedCandidates) {
      if (failures.has(r.number)) continue;
      const fork = proved.get(r.number);
      if (!fork) { failures.set(r.number, unprovenSubmitted()); continue; }
      const verifiedRange = provisional.get(r.number)!;
      try {
        await runGit(context.gitPath, ['update-ref', refs(r.number).before, fork], { signal: context.signal });
        provisional.set(r.number, { ...verifiedRange, before: fork });
      } catch (error) {
        if (context.signal?.aborted || error instanceof StorageCapacityError) throw error;
        failures.set(r.number, unprovenSubmitted());
      }
    }
    for (const request of candidates) {
      const result = provisional.get(request.number)!;
      const failed = failures.get(request.number);
      if (failed) {
        if (failed.retryable && result.status === 'partial') failures.set(request.number, new ImportFailure('The submitted comparison could not be fetched; the full landed range is unverified.', true));
        continue;
      }
      try {
        context.signal?.throwIfAborted();
        await inspectLandedChanges(context.gitPath, result.before, result.landed);
        verified.set(request.number, result);
      } catch (error) {
        if (context.signal?.aborted || error instanceof StorageCapacityError) throw error;
        failures.set(request.number, new ImportFailure('The exact landed range could not be compared locally.', true));
      }
    }
  }
  return { failures, verified };
}

async function pinOne(context: LandingContext, number: number, proposal: ResolvedLanding, depth: number, submittedCount?: number, sequenceStart?: string, submitted?: PinRequest['submitted']) {
  const request: PinRequest = { ...proposal, number, depth, submittedCount, sequenceStart, submitted };
  if (context.pin) {
    await context.pin(request);
    return proposal; // planning only; the batched importer must publish pinBatch.verified
  }
  const { failures, verified } = await pinBatch(context, [request]);
  if (failures.has(number)) throw failures.get(number)!;
  return verified.get(number)!;
}

const sameOrder = (a: string[], b: string[]) => a.length === b.length && a.every((subject, index) => subject === b[index]);

/**
 * Finds the revisions immediately before and after what a merged pull request landed.
 * Native merge topology and exact ordered submitted commit identities certify
 * landed ranges. Otherwise only a natively proven three-dot submitted patch is used.
 */
export async function resolveLanding(context: LandingContext, listed: ListedPull | PullDetail): Promise<ResolvedLanding> {
  const { github, owner, name, signal } = context;
  const listedMerge = 'mergeCommitSha' in listed ? listed.mergeCommitSha : undefined;
  let detail: PullDetail | undefined = 'url' in listed ? listed : undefined;
  const load = async () => (detail ??= await github.pull(owner, name, listed.number, signal));
  const pull = { number: listed.number };

  const landed = listedMerge ?? ('mergeCommit' in listed ? listed.mergeCommit : undefined) ?? (await load()).mergeCommit;
  const proven = (before: string, basis?: MergeBasis): ResolvedLanding => ({ before, landed: landed!, basis, status: 'ready' });

  const pin = (proposal: ResolvedLanding, depth: number, count?: number, sequenceStart?: string) => {
    const before = detail?.baseSha ?? listed.baseSha;
    const head = detail?.headSha ?? listed.headSha;
    return pinOne(context, pull.number, proposal, depth, count, sequenceStart, before && head ? { before, landed: head } : undefined);
  };

  if (landed) {
    const commit = await github.commit(owner, name, landed, signal);
    if (!commitPattern.test(landed) || commit.sha !== landed) throw new ImportFailure('The returned commit did not match the requested landing.', true);
    if (commit.parents.length === 2) {
      return pin(proven(commit.parents[0], 'merge-commit'), 1, detail?.commits ?? listed.commits);
    }
    if (commit.parents.length === 1) {
      const [parent] = commit.parents;
      const commits = (await load()).commits;
      if (commits <= 1) {
        return pin(proven(parent), 1, commits);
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
        const submitted = await github.pullCommits(owner, name, pull.number, signal);
        const sequence = chain.slice(0, count).reverse();
        if (chain.length === count + 1 && sameOrder(sequence.map(item => item.sha), submitted.map(item => item.sha))) {
          return pin(proven(chain[count].sha, 'rebase'), count + 1, count, chain[count - 1].sha);
        }
        if (chain.length === count + 1 && sameOrder(sequence.map(item => item.subject), submitted.map(item => item.subject))) {
          // Titles, even an exact sequence of titles, cannot prove commit identity.
          return pin(proven(parent), 1, commits);
        }
        if (chain[0]?.subject.endsWith(`(#${pull.number})`)) {
          return pin(proven(parent), 1, commits);
        }
      }
    }
  }

  const baseSha = listed.baseSha ?? (await load()).baseSha;
  const headSha = listed.headSha ?? (await load()).headSha;
  return pin({ before: baseSha, landed: headSha, basis: 'submitted-patch', status: 'partial', label: submittedPatchLabel }, 1);
}
