import { publicImportProof } from './public-import-proof.ts';
import { rm, rmdir } from 'node:fs/promises';
import { dirname } from 'node:path';
import { RetryableAppError } from '../errors.ts';
import { assertStorageCapacity, storageGitReservationBytes, storageGitReservationInodes, storageMetadataBytes, storageMetadataInodes } from '../capacity/index.ts';
import { localRepositoryPath } from '../merges/index.ts';
import { assertRepositoryFence, currentRepositoryFence } from '../access/index.ts';
import { forgetWorkspaces } from '../packages/index.ts';
import { type GithubClient, GithubError, RequestError, isLiteralBranch, parseBranch, parseRepositoryUrl, repositoryId } from '../repositories/index.ts';
import type { Store } from '../store/index.ts';
import type { Importer } from './importer.ts';
import type { RepositoryProofChecker, VisibilityBinding, VisibilityGrant } from './repository-visibility.ts';

export interface ImportService {
  /** Validates the request, resolves the repository on GitHub, queues the import and returns promptly. */
  submit(input: { url?: unknown; branch?: unknown; pullNumber?: unknown; reimport?: unknown }, visitorId?: string): Promise<ImportSummary>;
  /** Queues the next page of older merged pull requests for a repository that was imported before. */
  loadOlder(owner: string, name: string, admission?: {artifactKey:string;branch:string;visitorId:string;membershipEpoch:number}): ImportSummary;
}

/** Server-only provenance for a POST response. Never serialize or substitute a
 * different generation/current proof after the asynchronous import finishes. */
export interface ImportVerifiedAccess {
  readonly binding: VisibilityBinding;
  readonly membershipEpoch: number;
  readonly grant: VisibilityGrant;
  /** Exact admitted branch, rechecked at final HTTP handoff. */
  readonly branch: string;
  readonly confirmBranch: () => boolean;
}
export interface ImportSummary {
  id: string;
  owner: string;
  name: string;
  defaultBranch: string;
  branch: string;
  status: string;
  /** Place in the job queue while the import waits, starting at 1. */
  queuePosition?: number;
  /** Why the import waits, for example until the GitHub API budget resets. */
  failureReason?: string;
  /** A saved address was accepted but no current proof may expose its contents. */
  accessState?: 'needs-verification' | 'needs-reimport';
  readonly verifiedAccess?: ImportVerifiedAccess;
}

export interface ImportLimits {
  /** Most repositories the server holds; unset or 0 means no cap. */
  maxRepositories?: number;
  /** Lower-case owners whose repositories may be imported; empty allows any public repository. */
  allowedOwners?: string[];
  /** Most bytes of Git data kept under `gitRoot`; unset or 0 means no cap. */
  maxGitBytes?: number;
  /** Most repositories one visitor may hold in their collection; unset or 0 means no cap. */
  maxPerVisitor?: number;
}

export { parseAllowedOwners } from '../config/index.ts';

export function createImportService({
  store,
  github: legacyGithub,
  publicGithub,
  visibility,
  importer,
  now = Date.now,
  limits = {},
  gitRoot,
}: {
  store: Store;
  github: GithubClient;
  publicGithub?: GithubClient;
  visibility?: RepositoryProofChecker;
  importer: Pick<Importer, 'kick'>;
  now?: () => number;
  limits?: ImportLimits;
  /** Directory holding the Git data; required for the Git data cap. */
  gitRoot?: string;
}): ImportService {
  const { maxRepositories = 0, allowedOwners = [], maxGitBytes = 0, maxPerVisitor = 0 } = limits;
  // Physical free space is independent of the logical Git cache budget. A
  // new import cannot evict retained history to cross the filesystem reserve.
  const requireImportHeadroom = () => {
    assertStorageCapacity('git', storageGitReservationBytes, storageGitReservationInodes);
    assertStorageCapacity('database', storageMetadataBytes, storageMetadataInodes);
  };

  /** Removes least recently used repositories that have no pending job until the Git data fits the cap. */
  const makeRoom = async (target: { owner: string; name: string }) => {
    // Never attempt logical eviction as a repair for a low physical reserve.
    requireImportHeadroom();
    if (!maxGitBytes || !gitRoot) return;
    let used = store.gitBytes() + store.viewCache.bytes();
    while (used > maxGitBytes) {
      const victim = store.evictionCandidate(target);
      if (!victim) {
        throw new RequestError(
          `This server has used its ${maxGitBytes} byte Git data limit and every other repository is still being processed. Try again later.`,
          'storage-full',
        );
      }
      const path = localRepositoryPath(gitRoot, victim);
      if (!store.evictRepository(victim.owner, victim.name, victim.artifactKey)) {
        throw new RequestError('The repository collection changed during cleanup. Try again.', 'unavailable');
      }
      forgetWorkspaces(path);
      await rm(path, { recursive: true, force: true });
      const parent = dirname(path);
      await rmdir(parent).catch(() => undefined);
      if (victim.artifactKey) await rmdir(dirname(parent)).catch(() => undefined);
      used = store.gitBytes() + store.viewCache.bytes();
    }
  };
  const checkOwner = (owner: string) => {
    if (allowedOwners.length && !allowedOwners.includes(owner.toLowerCase())) {
      throw new RequestError(`This server only imports repositories owned by ${allowedOwners.join(', ')}.`, 'forbidden');
    }
  };
  const unavailable = (error: unknown) => {
    if (error instanceof GithubError) {
      throw new RequestError(error.message, error.status === 404 ? 'not-found' : error.retryable ? 'unavailable' : 'bad-gateway');
    }
    throw error;
  };

  const retryAfter = (error: GithubError, github: GithubClient) => {
    const reset = error.resetAt ?? github.status?.().resetAt;
    return reset && Number.isFinite(reset) ? Math.min(86_400, Math.max(1, Math.ceil(reset - now() / 1000))) : 60;
  };

  const summarize = (repository: NonNullable<ReturnType<Store['importAdmissionHeader']>>): ImportSummary => {
    const status = repository.status === 'active' ? 'ready' : (repository.status ?? 'queued');
    const position = status === 'queued' ? store.queuePosition(repository.owner, repository.name, now()) : undefined;
    return {
      id: repositoryId(repository),
      owner: repository.owner,
      name: repository.name,
      defaultBranch: repository.defaultBranch,
      branch: repository.branch ?? repository.defaultBranch,
      status,
      ...(position ? { queuePosition: position } : {}),
      ...(status === 'queued' && repository.failureReason ? { failureReason: repository.failureReason } : {}),
    };
  };

  // The ordinary application enables this gate. Standalone older fixture callers
  // can exercise the original import mechanics without contacting a real service.
  const exactBinding = (owner: string, name: string): VisibilityBinding | undefined => {
    const b = store.accessIdentity(owner, name);
    return b && !b.blocked ? { owner: b.owner, name: b.name, repositoryId: b.repositoryId, upstreamId: b.upstreamId, artifactKey: b.artifactKey } : undefined;
  };
  const expected = (binding: VisibilityBinding | undefined) => binding
    ? { expectedArtifactKey: binding.artifactKey, expectedRepositoryId: binding.repositoryId } : {};
  const needsVerification = (retryAfter=60) => new RetryableAppError('unavailable', 'GitHub could not confirm that the repository is public. Verify it and try again.', retryAfter);
  const safeAccepted = (owner: string, name: string, state: 'needs-verification' | 'needs-reimport'): ImportSummary => ({
    id: `${owner}/${name}`, owner, name, defaultBranch: '', branch: '', status: 'queued', accessState: state,
  });

  return {
    loadOlder(owner, name, admission) {
      const fence=currentRepositoryFence();
      const strict=!!visibility||!!fence||!!admission;
      const conflict=()=>new RequestError('The tracked branch changed during this import.', 'conflict');
      if(strict&&(!fence||!admission))throw needsVerification();
      const repository=store.importAdmissionHeader(owner,name);
      if(!repository)throw new RequestError('Unknown repository','not-found');
      const binding=strict?exactBinding(owner,name):undefined;
      const assertOlder=()=>{
        if(strict){
          if(!admission||!fence||currentRepositoryFence()!==fence||!binding||
            fence.repository!==owner+'/'+name||fence.dataKey!=='artifact:'+admission.artifactKey||
            binding.artifactKey!==admission.artifactKey||repository.artifactKey!==admission.artifactKey||
            repository.branch!==admission.branch||!store.importBranchMatches(binding,admission.branch)||
            !store.importMemberBranchMatches(admission.visitorId,binding,admission.branch,admission.membershipEpoch))throw conflict();
          // The held visitor request's original proof/lease is authority here,
          // never a newer shared checker.current(address) grant.
          assertRepositoryFence();
        }
      };
      assertOlder();
      const queue=repository.olderAvailable;
      if(queue){
        requireImportHeadroom();
        store.enqueueImport({
          owner,name,defaultBranch:repository.defaultBranch,branch:repository.branch??repository.defaultBranch,mode:'older',
          ...(binding?{upstreamId:binding.upstreamId}:{}),...expected(binding),assertAdmission:assertOlder,
          ...(admission?{admissionMember:{visitorId:admission.visitorId,membershipEpoch:admission.membershipEpoch}}:{}),
        },now());
      }
      const after=store.importAdmissionHeader(owner,name);
      if(!after||(strict&&(after.artifactKey!==admission?.artifactKey||after.branch!==admission?.branch)))throw conflict();
      const summary=summarize(after);
      assertOlder();
      if(queue)importer.kick();
      return summary;
    },

    async submit({ url, branch: requested, pullNumber, reimport }, visitorId) {
      const ref = parseRepositoryUrl(url);
      const branch = parseBranch(requested);
      if (pullNumber !== undefined && (typeof pullNumber !== 'number' || !Number.isSafeInteger(pullNumber) || pullNumber <= 0 || branch)) {
        throw new RequestError('Enter a positive PR number without a separate branch.');
      }
      checkOwner(ref.owner);
      const intent = visibility && visitorId ? store.savedAddresses(visitorId).find((saved) =>
        saved.owner.toLowerCase() === ref.owner.toLowerCase() && saved.name.toLowerCase() === ref.name.toLowerCase()) : undefined;
      if (visibility) {
        if (reimport !== undefined && reimport !== true) throw new RequestError('Invalid reimport request.');
        const retired = intent?.state === 'reopen-required';
        if (retired && reimport !== true) throw new RequestError('This saved repository must be explicitly imported again before its content can be accessed.', 'conflict');
        if (reimport === true && !retired) throw new RequestError('This saved address does not require reimport.', 'conflict');
      }
      const binding = store.importIdentity(ref.owner, ref.name);
      // Older library callers without the lifecycle policy cannot authorize an
      // explicit new incarnation of a retired address. Only the configured
      // normal application may do that through its saved-address intent.
      if (!visibility && !binding && store.wasRetired(ref.owner,ref.name))
        throw new RequestError('The original public repository is no longer available.', 'not-found');
      const bound = visibility ? exactBinding(ref.owner, ref.name) : undefined;
      const initialBranch = bound ? store.importBranchForBinding(bound) : undefined;
      const initialMember = bound && visitorId && intent?.state==='bound' ? store.memberIdentity(visitorId,bound.owner,bound.name) : undefined;
      const branchConflict = () => new RequestError('The tracked branch does not match this import. Its saved contents were not reused.', 'conflict');
      // An unknown incarnation necessarily requires new bounded Git work.
      // Already verified cached workspace reads and explicit access checks
      // remain separate from this import admission.
      if (visibility && !bound) requireImportHeadroom();
      const legacyId = !visibility && publicGithub && !binding ? store.legacyImportId(ref.owner, ref.name) : undefined;
      const verify = !!visibility || !!binding || (!!publicGithub && legacyId === undefined);
      const github = verify ? publicGithub : legacyGithub;
      if (!github) throw new RequestError('Anonymous repository verification is unavailable.', 'unavailable');
      let identity: Awaited<ReturnType<GithubClient['repository']>>;
      let grant: VisibilityGrant | undefined;
      const checkedBound = async (fresh = false) => {
        if (!visibility || !bound) throw needsVerification();
        const result = await visibility.acquire(bound, { fresh });
        if (result.state === 'denied') throw new RequestError('The saved repository access changed. Reopen its public address.', 'conflict');
        if (result.state !== 'verified') throw needsVerification('retryAfterSeconds' in result && typeof result.retryAfterSeconds==='number' ? result.retryAfterSeconds : 60);
        grant = result;
        const metadata = visibility.repository(result);
        if (!metadata) throw needsVerification();
        return metadata;
      };
      const assertGrant = () => {
        if (visibility && bound && (!grant || !visibility.isCurrent(grant))) throw needsVerification();
      };
      try {
        identity = visibility && bound ? await checkedBound() :
          verify ? await publicImportProof(store, github, ref, binding) : await github.repository(ref.owner, ref.name);
      } catch (error) {
        if (!(error instanceof GithubError)) throw error;
        if (error.status === 404) throw new RequestError('Not found on GitHub. The repository must be public.', 'not-found');
        if (error.status === 429) {
          // An existing member may reopen their own workspace, but an unknown visibility
          // decision cannot create membership, select a branch, or queue a new import.
          if (!verify && visitorId && !branch && pullNumber === undefined && store.members(visitorId).has(repositoryId(ref))) {
            const held = store.importAdmissionHeader(ref.owner, ref.name);
            if (held) return summarize(held);
          }
          throw new RetryableAppError('rate-limited', 'The GitHub API rate limit was reached. Try again later to verify the repository is public.', retryAfter(error, github));
        }
        throw new RetryableAppError('unavailable', 'GitHub could not confirm that the repository is public. Try again later.', 60);
      }
      // No caller learns a retained branch mismatch before public identity
      // verification. For a bound request, keep the originally observed branch.
      if(bound && (!initialBranch || (branch && branch!==initialBranch) || !store.importBranchMatches(bound,initialBranch)))throw branchConflict();
      if(bound&&visitorId&&intent?.state==='bound'&&(!initialBranch||intent.branch!==initialBranch||!initialMember||
        !store.importMemberBranchMatches(visitorId,bound,initialBranch,initialMember.membershipEpoch)))throw branchConflict();
      // Legacy submissions may finish after an eviction. Never start a new, unbound import using that old observation.
      const enrollment = verify ? { upstreamId: identity.upstreamId, ...expected(bound) } : legacyId === undefined ? {} : { expectedLegacyId: legacyId };
      // A new unbound address gets the #85 anonymous admission check again
      // after awaited branch/PR/capacity work; never bless old cached data with it.
      const checkBeforeWrite = async () => {
        if (!visibility) return;
        if (bound) { assertGrant(); return; }
        const fresh = await publicImportProof(store, github, ref).catch(unavailable);
        if (fresh.upstreamId !== identity.upstreamId || fresh.defaultBranch !== identity.defaultBranch ||
          fresh.owner !== identity.owner || fresh.name !== identity.name)
          throw new RequestError('The repository changed during verification. Reopen its current URL.', 'conflict');
      };
      const address = { owner: identity.owner, name: identity.name, defaultBranch: identity.defaultBranch, ...enrollment };
      checkOwner(identity.owner);
      if (maxRepositories) {
        if (store.importRepositoryCount() >= maxRepositories && !store.importAdmissionHeader(identity.owner, identity.name)) {
          throw new RequestError(`This server already holds its limit of ${maxRepositories} repositories. Try again later.`, 'storage-full');
        }
      }
      if (branch && !(await github.branchExists(identity.owner, identity.name, branch).catch(unavailable))) {
        throw new RequestError(`The branch ${branch} was not found.`, 'not-found');
      }
      assertGrant();
      if (visitorId && maxPerVisitor) {
        const held = visibility ? new Set(store.savedAddresses(visitorId).map((saved) => `${saved.owner.toLowerCase()}/${saved.name.toLowerCase()}`)) : store.members(visitorId);
        const id = `${identity.owner}/${identity.name}`;
        if (held.size >= maxPerVisitor && !held.has(visibility ? id.toLowerCase() : id)) {
          throw new RequestError(`Your collection already holds ${maxPerVisitor} repositories. Remove one to add another.`, 'forbidden');
        }
      }
      // A repository another visitor already imported is reused instead of imported again.
      const admission = store.importAdmissionState(identity.owner, identity.name, typeof pullNumber === 'number' ? pullNumber : undefined);
      const existing = admission?.repository;
      const tracked = initialBranch ?? existing?.branch ?? existing?.defaultBranch;
      const selectedBranch = branch ?? tracked ?? identity.defaultBranch;
      if(!isLiteralBranch(selectedBranch) || (tracked && tracked!==selectedBranch))throw branchConflict();
      if(bound && !store.importBranchMatches(bound,selectedBranch))throw branchConflict();
      // Capture the actual row returned by the enrollment transaction. Even a
      // replacement with the same upstream ID must not inherit this operation.
      let enrolled = bound;
      let admittedWrite = false;
      const enqueue = (request: Parameters<Store['enqueueImport']>[0]) => {
        requireImportHeadroom();
        const result = store.enqueueImport({ ...request, branch:selectedBranch, ...expected(enrolled), assertAdmission:assertGrant,
          ...(visibility&&visitorId?{admissionMember:{visitorId,membershipEpoch:initialMember?.membershipEpoch}}:{}),
        }, now());
        admittedWrite = true;
        if (visibility) {
          const active = exactBinding(identity.owner, identity.name);
          if (!active || active.repositoryId !== result.repositoryId || active.upstreamId !== identity.upstreamId ||
              (enrolled && active.artifactKey !== enrolled.artifactKey))
            throw new RequestError('The repository changed during enrollment. Reopen its public address.', 'conflict');
          if(!store.importBranchMatches(active,selectedBranch))throw branchConflict();
          enrolled = active;
        }
        return result;
      };
      // Keep the exact enrollment epoch returned inside the membership
      // transaction. Finishing proof must never adopt a later re-add.
      let membershipEpoch: number | undefined;
      const addVisitor = () => {
        if (visibility) {
          assertGrant();
          const active = exactBinding(identity.owner, identity.name);
          if (!active || !enrolled || active.upstreamId !== identity.upstreamId ||
            active.repositoryId !== enrolled.repositoryId || active.artifactKey !== enrolled.artifactKey)
            throw new RequestError('The repository changed during verification. Reopen its current URL.', 'conflict');
          // Idempotent reopening of an existing member does not require a
          // new large reservation; new membership itself is a durable write.
          if (!admittedWrite && !store.memberIdentity(visitorId!, identity.owner, identity.name))
            assertStorageCapacity('database', storageMetadataBytes, storageMetadataInodes);
          const receipt = store.addBoundReceipt(visitorId!, { ...enrolled, blocked: false },{branch:selectedBranch,assertCurrent:assertGrant,membershipEpoch:initialMember?.membershipEpoch});
          if (!receipt) throw new RequestError('The repository changed during verification. Reopen its current URL.', 'conflict');
          membershipEpoch = receipt.membershipEpoch;
          return;
        }
        if (verify) {
          const current = store.importIdentity(identity.owner, identity.name);
          if (!current || current.blocked || current.upstreamId !== identity.upstreamId || (binding && current.artifactKey !== binding.artifactKey)) {
            throw new RequestError('The repository changed during verification. Reopen its current URL.', 'conflict');
          }
        }
        if (legacyId !== undefined && store.legacyImportId(identity.owner, identity.name) !== legacyId) {
          throw new RequestError('The repository changed during verification. Reopen its current URL.', 'conflict');
        }
        store.add(visitorId!, identity.owner, identity.name);
      };
      const finish = async (): Promise<ImportSummary> => {
        if (visibility) {
          const active = exactBinding(identity.owner, identity.name);
          if (!active || !enrolled || active.upstreamId !== identity.upstreamId ||
            active.repositoryId !== enrolled.repositoryId || active.artifactKey !== enrolled.artifactKey)
            return safeAccepted(identity.owner, identity.name, 'needs-reimport');
          // For a previously bound artifact keep the original grant, not a newer one.
          const result = bound ? grant : await visibility.acquire(active);
          if (!result || result.state !== 'verified' || !visibility.isCurrent(result))
            return safeAccepted(identity.owner, identity.name, result?.state === 'denied' ? 'needs-reimport' : 'needs-verification');
          if (!visitorId) return safeAccepted(identity.owner, identity.name, 'needs-verification');
          const member = store.memberIdentity(visitorId, identity.owner, identity.name);
          if (!member || member.membershipEpoch !== membershipEpoch ||
              member.repositoryId !== active.repositoryId || member.artifactKey !== active.artifactKey ||
              member.upstreamId !== active.upstreamId || member.owner !== active.owner || member.name !== active.name)
            return safeAccepted(identity.owner, identity.name, 'needs-verification');
          const repository = store.importAdmissionHeader(identity.owner, identity.name);
          if (!repository || repository.artifactKey !== active.artifactKey || repository.branch!==selectedBranch || !store.importBranchMatches(active,selectedBranch))
            return safeAccepted(identity.owner, identity.name, 'needs-reimport');
          const summary = summarize(repository);
          const after = store.memberIdentity(visitorId, identity.owner, identity.name);
          if (!after || after.membershipEpoch !== member.membershipEpoch || after.repositoryId !== member.repositoryId ||
            after.artifactKey !== member.artifactKey || after.upstreamId !== member.upstreamId || !visibility.isCurrent(result) || !store.importBranchMatches(active,selectedBranch))
            return safeAccepted(identity.owner, identity.name, 'needs-verification');
          const captured=Object.freeze({...active});
          const evidence:ImportVerifiedAccess=Object.freeze({binding:captured,membershipEpoch:member.membershipEpoch,grant:result,
            branch:selectedBranch,confirmBranch:()=>store.importBranchMatches(captured,selectedBranch)});
          Object.defineProperty(summary,'verifiedAccess',{value:evidence,enumerable:false});
          return summary;
        }
        const repository = store.importAdmissionHeader(identity.owner, identity.name);
        if (!repository) return safeAccepted(identity.owner, identity.name, 'needs-reimport');
        return summarize(repository);
      };
      if (typeof pullNumber === 'number') {
        const stored = admission?.selectedMerge;
        if (!stored || (stored.status && !['ready', 'partial'].includes(stored.status))) {
          requireImportHeadroom();
          const detail = await github.pull(identity.owner, identity.name, pullNumber).catch((error: unknown): never => {
            if (error instanceof GithubError) {
              if (error.status === 404) throw new RequestError(`PR #${pullNumber} was not found in this public repository.`, 'not-found');
              if (error.status === 422) throw new RequestError(error.message, 'unprocessable');
              if (error.status === 429) throw new RequestError(error.message, 'rate-limited');
            }
            return unavailable(error);
          });
          const tracked = selectedBranch;
          if (detail.baseBranch && detail.baseBranch !== tracked) {
            throw new RequestError(`PR #${pullNumber} was merged into ${detail.baseBranch}, not the tracked branch ${tracked}.`, 'unprocessable');
          }
          if (verify) {
            const fresh = await publicImportProof(store, github, ref, binding).catch(unavailable);
            assertGrant();
            if (fresh.upstreamId !== identity.upstreamId) throw new RequestError('The repository changed during verification. Reopen its current URL.', 'conflict');
          }
          await makeRoom(identity);
          await checkBeforeWrite();
          // A targeted job handles just this PR and does not advance the paged history cursor.
          enqueue({ ...address, branch: tracked, visitorId, target: {
            number: pullNumber, url: `https://github.com/${identity.owner}/${identity.name}/pull/${pullNumber}`,
            before: '', landed: '', mergedAt: detail.mergedAt, title: detail.title, author: detail.author, status: 'queued',
          } });
          // A fresh collection still gets the ordinary branch map and paginated history in the background.
          if (!existing) enqueue({ ...address, branch: tracked, visitorId });
        }
        if (visitorId) addVisitor();
        const accepted = await finish();
        importer.kick();
        return accepted;
      }
      const reusable =
        visitorId && existing && existing.status !== 'failed' && (!branch || branch === (existing.branch ?? existing.defaultBranch));
      // A repository whose last import stopped at its time limit continues where it stopped.
      const unfinished = admission?.queuedMerge ?? false;
      if (!reusable || unfinished) {
        if (!reusable) await makeRoom(identity);
        await checkBeforeWrite();
        enqueue({ ...address, branch:selectedBranch, visitorId });
      }
      if (visitorId) addVisitor();
      const accepted = await finish();
      importer.kick();
      return accepted;
    },
  };
}
