import { createHmac, randomBytes, randomUUID } from 'node:crypto';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { AppError, RetryableAppError } from '../errors.ts';
import { isRepositoryNamePair } from '../repositories/index.ts';
import type { RepositorySummaryScope } from '../repositories/index.ts';
import type { VisibilityGrant, VisibilityChecker, ImportVerifiedAccess } from '../jobs/index.ts';
import type { AccessMemberIdentity, SavedRepositoryAddress } from '../store/index.ts';
import { withRepositoryFence, repositoryDataKey } from '../access/index.ts';

type Membership = AccessMemberIdentity;
export interface RepositoryAccessOptions {
  store: {
    memberIdentity(visitorId:string,owner:string,name:string): AccessMemberIdentity | undefined;
    savedAddresses(visitorId:string): SavedRepositoryAddress[];
  };
  checker: Pick<VisibilityChecker,'current'|'acquire'|'isCurrent'|'deadline'|'remainingMs'>;
}
/** A shared repository proof is not a visitor's explicit-open permission. */
type Lease = {
  visitorId: string; member: Membership; proof: VisibilityGrant;
  nonce:string; deadline:number; controller:AbortController; signal:AbortSignal;
};
const maxVisitorGrants = 4096;
type Address = {owner: string; name: string};
export type SavedAccessIntent = Address & { branch?: string; state: 'needs-reimport' | 'needs-verification' };

const unknown = () => new AppError('not-found', 'Unknown repository');
class ReopenRequired extends AppError {
  constructor() { super('conflict', 'This saved repository needs to be reopened and imported again before its content can be accessed.'); }
}
class VerificationRequired extends RetryableAppError {
  constructor(seconds=5) {
    super('unavailable', 'Verify that this repository is still public to continue.',
      Number.isFinite(seconds) ? Math.max(1,Math.min(86_400,Math.ceil(seconds))) : 5);
  }
}
export function repositoryAccessReason(error: unknown): 'reopen' | 'verify' | undefined {
  return error instanceof ReopenRequired ? 'reopen' : error instanceof VerificationRequired ? 'verify' : undefined;
}
const reopen = () => new ReopenRequired();
const pending = (seconds?:number) => new VerificationRequired(seconds);
const key = (owner: string, name: string) => `${owner}/${name}`;
const sameBinding = (a: VisibilityGrant['binding'], b: VisibilityGrant['binding']) => a.repositoryId===b.repositoryId &&
  a.upstreamId===b.upstreamId && a.artifactKey===b.artifactKey && a.owner===b.owner && a.name===b.name;
const sameMember = (a: Membership | undefined, b: Membership) => !!a && !a.blocked && sameBinding(a,b) &&
  a.membershipEpoch === b.membershipEpoch;
const activeKey = (visitor:string,owner:string,name:string) => JSON.stringify([visitor,owner.toLowerCase(),name.toLowerCase()]);

/** The browser holds no authorization token. Keep exact request/visitor/identity proof
 * in server memory; a new verification may not extend an in-flight operation. */
export function registerRepositoryAccess(app: FastifyInstance, { store, checker }: RepositoryAccessOptions) {
  const scopeSecret = randomBytes(32);
  const scope = (lease: Lease) => createHmac('sha256',scopeSecret).update(JSON.stringify([
    lease.visitorId, lease.member.repositoryId, lease.member.artifactKey, lease.member.membershipEpoch, lease.proof.epoch, lease.proof.version,lease.nonce
  ])).digest('base64url');
  // The address slot contains exactly one immutable member/identity/grant tuple.
  // Inactive/evicted slots deny access rather than borrowing a worker's newer proof.
  const active = new Map<string,Lease>();
  const retire = (id:string,lease:Lease) => {
    if (active.get(id)!==lease) return;
    active.delete(id);
    lease.controller.abort();
  };
  const held = new WeakMap<FastifyRequest, Map<string, Lease>>();
  const saved = (request: FastifyRequest, owner: string, name: string) =>
    !!request.visitorId && store.savedAddresses(request.visitorId).some(x => x.owner.toLowerCase() === owner.toLowerCase() && x.name.toLowerCase() === name.toLowerCase());
  const member = (request: FastifyRequest, owner: string, name: string): Membership => {
    if (!request.visitorId || !isRepositoryNamePair(owner, name)) throw unknown();
    const result = store.memberIdentity(request.visitorId, owner, name);
    // Check membership *before* upstream proof or any access to repository contents.
    if (!result || result.blocked) throw saved(request, owner, name) ? reopen() : unknown();
    return result;
  };
  const assertLease = (request: FastifyRequest, lease: Lease) => {
    if (request.visitorId !== lease.visitorId || !sameBinding(lease.proof.binding,lease.member)) throw unknown();
    const live = store.memberIdentity(lease.visitorId, lease.member.owner, lease.member.name);
    if (!live || live.blocked) throw saved(request, lease.member.owner, lease.member.name) ? reopen() : unknown();
    if (!sameMember(live, lease.member)) throw pending();
    const id=activeKey(lease.visitorId,lease.member.owner,lease.member.name);
    if (active.get(id)!==lease) throw pending();
    if (lease.signal.aborted || performance.now()>=lease.deadline || !checker.isCurrent(lease.proof)) {
      retire(id,lease);throw pending();
    }
  };
  const current = (visitor:string, m:Membership):Lease|undefined => {
    const id=activeKey(visitor,m.owner,m.name),lease=active.get(id);
    if (!lease) return undefined;
    if (!sameMember(m,lease.member) || lease.signal.aborted || performance.now()>=lease.deadline || !checker.isCurrent(lease.proof)) {
      retire(id,lease);return undefined;
    }
    return lease;
  };
  /** Only explicit access/import handlers may install a visitor grant. */
  const install = (request: FastifyRequest, m:Membership, proof:VisibilityGrant):Lease => {
    const visitorId=request.visitorId;
    if (!visitorId || !sameMember(store.memberIdentity(visitorId,m.owner,m.name),m) || !sameBinding(proof.binding,m) ||
        !checker.isCurrent(proof)) throw pending();
    const remaining=checker.remainingMs(proof);
    if (remaining<=0) throw pending();
    const controller=new AbortController();
    const signal=AbortSignal.any([controller.signal,checker.deadline(proof)]);
    if (signal.aborted) throw pending();
    const id=activeKey(visitorId,m.owner,m.name);
    for (const [other,old] of active) {
      if (old.signal.aborted || performance.now()>=old.deadline) retire(other,old);
    }
    const old=active.get(id);if(old)retire(id,old);
    while (active.size>=maxVisitorGrants) {
      const [first,lease]=active.entries().next().value!;
      retire(first,lease);
    }
    const lease:Lease={visitorId,member:m,proof,nonce:randomUUID(),deadline:performance.now()+remaining,controller,signal};
    active.set(id,lease);
    return lease;
  };
  const remember = (request: FastifyRequest, lease: Lease) => {
    let map = held.get(request);
    if (!map) held.set(request, map = new Map());
    const id = key(lease.member.owner,lease.member.name);
    const original=map.get(id)??lease;
    assertLease(request,original);
    map.set(id,original);
    return original;
  };
  const capture = (request: FastifyRequest, owner: string, name: string): Lease => {
    const m = member(request, owner, name);
    const previous = held.get(request)?.get(key(m.owner,m.name));
    if (previous) { assertLease(request,previous);return previous; }
    const lease=current(request.visitorId!,m);
    if (!lease) throw pending();
    return remember(request,lease);
  };
  const grantMetadata = (lease: Lease) => {
    const remaining = Math.floor(Math.min(checker.remainingMs(lease.proof),lease.deadline-performance.now()));
    if (remaining <= 0) throw pending();
    return {accessRemainingMs:remaining,accessScope:scope(lease)};
  };
  const access = {
    capture,
    currentMetadata(request: FastifyRequest, owner: string, name: string) {
      // Passive reads never install or renew a visitor grant.
      try { return grantMetadata(capture(request,owner,name)); }
      catch (error) { if (error instanceof AppError) return undefined; throw error; }
    },
    importMetadata(request:FastifyRequest,owner:string,name:string,evidence:ImportVerifiedAccess|undefined) {
      // Only the original, still-current import evidence can authorize the
      // returned summary. Never dress generation A metadata with B's scope.
      if (!evidence) return undefined;
      try {
        if(!evidence.confirmBranch())return undefined;
        const m=member(request,owner,name);
        if (!sameBinding(evidence.binding,m) || evidence.membershipEpoch!==m.membershipEpoch ||
            !sameBinding(evidence.grant.binding,evidence.binding)) return undefined;
        // Ordinary missing-PR submissions in an already verified workspace
        // preserve that exact visitor lease, avoiding needless remount/abort.
        const old=current(request.visitorId!,m);
        const lease=old?.proof===evidence.grant ? old : install(request,m,evidence.grant);
        if(!evidence.confirmBranch()){retire(activeKey(request.visitorId!,m.owner,m.name),lease);return undefined;}
        return grantMetadata(remember(request,lease));
      } catch (error) {
        if(error instanceof AppError)return undefined;
        throw error;
      }
    },
    forget(request:FastifyRequest,owner:string,name:string) {
      if(!request.visitorId)return;
      const id=activeKey(request.visitorId,owner,name),lease=active.get(id);
      if(lease)retire(id,lease);
    },
    assert(request: FastifyRequest) {
      for (const item of held.get(request)?.values() ?? []) assertLease(request, item);
    },
    async verify(request: FastifyRequest, owner: string, name: string) {
      const before = member(request, owner, name);
      const result = await checker.acquire(before);
      const after = member(request, owner, name);
      if (!sameMember(after, before)) throw reopen();
      if (result.state === 'denied') throw reopen();
      if (result.state !== 'verified') throw pending(result.retryAfterSeconds);
      remember(request,install(request,before,result));
    },
    list(request: FastifyRequest): { visible: Map<string,{accessRemainingMs:number;accessScope:string}>; intents: SavedAccessIntent[]; scope?: RepositorySummaryScope } {
      const visible = new Map<string,{accessRemainingMs:number;accessScope:string}>(), intents: SavedAccessIntent[] = [];
      // The collection projection uses only the exact original leases held by
      // this request. This is server-internal and never part of its response.
      const members: Membership[] = [];
      for (const address of request.visitorId ? store.savedAddresses(request.visitorId) : []) {
        const {owner, name, branch} = address;
        const m = store.memberIdentity(request.visitorId!, owner, name);
        if (!m || m.blocked || address.state === 'reopen-required') {
          intents.push({owner,name,...(branch ? {branch}:{}),state:'needs-reimport'});
          continue;
        }
        const lease=current(request.visitorId!,m);
        if (!lease) { intents.push({owner,name,...(branch ? {branch}:{}),state:'needs-verification'}); continue; }
        const original = remember(request,lease);
        visible.set(key(m.owner,m.name),grantMetadata(original));
        members.push(original.member);
      }
      const result: { visible: typeof visible; intents: typeof intents; scope?: RepositorySummaryScope } = {visible,intents};
      // Defensive: even accidental serialization of the helper's result may
      // not expose the exact internal visitor/member bindings.
      if(request.visitorId&&members.length)Object.defineProperty(result,'scope',{value:{visitorId:request.visitorId,members},enumerable:false});
      return result;
    },
    matchesArtifact(request: FastifyRequest, repo: {owner:string;name:string;artifactKey?:string}) {
      return held.get(request)?.get(key(repo.owner,repo.name))?.member.artifactKey === repo.artifactKey && !!repo.artifactKey;
    },
    /** Exact original identity for operation logs, not returned in response. */
    logScope(request: FastifyRequest, owner: string, name: string) {
      const { member: m } = capture(request, owner, name);
      return { artifactKey: m.artifactKey, membershipEpoch: m.membershipEpoch };
    },
    signal(request: FastifyRequest, owner: string, name: string) {
      return capture(request,owner,name).signal;
    },
    run<T>(request: FastifyRequest, owner: string, name: string, work: () => T): T {
      const { member: m, signal } = capture(request, owner, name);
      return withRepositoryFence({
        repository: key(m.owner,m.name),
        dataKey: repositoryDataKey(m),
        assert: () => access.assert(request),
        signal,
      }, work);
    },
  };

  app.addHook('onClose',async()=>{for(const [id,lease] of active)retire(id,lease);});
  // A single fail-closed gate covering all content routes under this address,
  // including implicit HEAD and future subresources. DELETE collection entries
  // and explicit verification never expose cached data and do not require proof.
  app.addHook('onRoute', route => {
    if (!route.url.startsWith('/api/repositories/:owner/:name/')) return;
    if (route.url === '/api/repositories/:owner/:name/access') return;
    const handler = route.handler;
    route.handler = function(request, reply) {
      const { owner, name } = request.params as Address;
      return access.run(request, owner, name, () => handler.call(this, request, reply));
    };
  });
  // JSON serialization/encoding can consume the last part of a grant's window.
  // Replace *any* stale response including 304, gzipped payload, or error text.
  app.addHook('onSend', async (request, reply, payload) => {
    if (!held.has(request)) return payload;
    let error: AppError;
    try {
      access.assert(request);
      const leases = held.get(request)!;
      reply.header('cache-control','private, no-store');
      if (leases.size === 1) reply.header('x-repository-scope',scope(leases.values().next().value!));
      return payload;
    }
    catch (failure) { error = failure instanceof AppError ? failure : pending(); }
    for (const header of ['etag','content-encoding','content-length','server-timing','last-modified']) reply.removeHeader(header);
    reply.code(error.status).type('application/json; charset=utf-8').header('cache-control','private, no-store');
    if (error instanceof RetryableAppError) reply.header('retry-after',String(error.retryAfterSeconds));
    reply.header('x-repository-access',repositoryAccessReason(error) ?? 'verify');
    return JSON.stringify({error:error.message});
  });
  return access;
}

export type RepositoryAccess = ReturnType<typeof registerRepositoryAccess>;
