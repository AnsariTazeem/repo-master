import { createHmac, randomBytes } from 'node:crypto';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { AppError, RetryableAppError } from '../errors.ts';
import { isRepositoryNamePair } from '../repositories/index.ts';
import type { VisibilityGrant, VisibilityChecker } from '../jobs/repository-visibility.ts';
import type { AccessMemberIdentity, SavedRepositoryAddress } from '../store/repository-lifecycle.ts';
import { withRepositoryFence, repositoryDataKey } from '../repositories/operation-scope.ts';

type Membership = AccessMemberIdentity;
export interface RepositoryAccessOptions {
  store: {
    memberIdentity(visitorId:string,owner:string,name:string): AccessMemberIdentity | undefined;
    savedAddresses(visitorId:string): SavedRepositoryAddress[];
  };
  checker: Pick<VisibilityChecker,'current'|'acquire'|'isCurrent'|'deadline'|'remainingMs'>;
}
type Lease = { visitorId: string; member: Membership; proof: VisibilityGrant };
type Address = {owner: string; name: string};
export type SavedAccessIntent = Address & { branch?: string; state: 'needs-reimport' | 'needs-verification' };

const unknown = () => new AppError('not-found', 'Unknown repository');
class ReopenRequired extends AppError {
  constructor() { super('conflict', 'This saved repository needs to be reopened and imported again before its content can be accessed.'); }
}
class VerificationRequired extends RetryableAppError {
  constructor() { super('unavailable', 'Verify that this repository is still public to continue.', 5); }
}
export function repositoryAccessReason(error: unknown): 'reopen' | 'verify' | undefined {
  return error instanceof ReopenRequired ? 'reopen' : error instanceof VerificationRequired ? 'verify' : undefined;
}
const reopen = () => new ReopenRequired();
const pending = () => new VerificationRequired();
const key = (owner: string, name: string) => `${owner}/${name}`;
const sameMember = (a: Membership | undefined, b: Membership) => !!a && !a.blocked && a.repositoryId === b.repositoryId &&
  a.upstreamId === b.upstreamId && a.artifactKey === b.artifactKey && a.membershipEpoch === b.membershipEpoch &&
  a.owner === b.owner && a.name === b.name;

/** The browser holds no authorization token. Keep exact request/visitor/identity proof
 * in server memory; a new verification may not extend an in-flight operation. */
export function registerRepositoryAccess(app: FastifyInstance, { store, checker }: RepositoryAccessOptions) {
  const scopeSecret = randomBytes(32);
  const scope = (lease: Lease) => createHmac('sha256',scopeSecret).update(JSON.stringify([
    lease.visitorId, lease.member.repositoryId, lease.member.artifactKey, lease.member.membershipEpoch, lease.proof.epoch, lease.proof.version
  ])).digest('base64url');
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
    if (request.visitorId !== lease.visitorId || lease.proof.binding.artifactKey !== lease.member.artifactKey ||
        lease.proof.binding.repositoryId !== lease.member.repositoryId || lease.proof.binding.upstreamId !== lease.member.upstreamId ||
        lease.proof.binding.owner !== lease.member.owner || lease.proof.binding.name !== lease.member.name) throw unknown();
    const live = request.visitorId && store.memberIdentity(request.visitorId, lease.member.owner, lease.member.name);
    if (!live || live.blocked) throw saved(request, lease.member.owner, lease.member.name) ? reopen() : unknown();
    if (!sameMember(live, lease.member)) throw pending();
    if (!checker.isCurrent(lease.proof)) throw pending();
  };
  const remember = (request: FastifyRequest, m: Membership, proof: VisibilityGrant) => {
    let map = held.get(request);
    if (!map) held.set(request, map = new Map());
    const id = key(m.owner, m.name);
    const lease = map.get(id) ?? { visitorId: request.visitorId!, member: m, proof };
    assertLease(request, lease);
    map.set(id, lease);
    return lease;
  };
  const capture = (request: FastifyRequest, owner: string, name: string): Lease => {
    const m = member(request, owner, name);
    const previous = held.get(request)?.get(key(m.owner, m.name));
    if (previous) { assertLease(request, previous); return previous; }
    const proof = checker.current(m);
    if (!proof) throw pending();
    return remember(request, m, proof);
  };
  const grantMetadata = (lease: Lease) => {
    const remaining = checker.remainingMs(lease.proof);
    if (remaining <= 0) throw pending();
    return {accessRemainingMs:remaining,accessScope:scope(lease)};
  };
  const access = {
    capture,
    currentMetadata(request: FastifyRequest, owner: string, name: string) {
      // Import return is not a new proof grant. Expose only metadata for a member
      // currently holding the verified exact artifact; caller uses safe intent otherwise.
      try { return grantMetadata(capture(request,owner,name)); }
      catch (error) { if (error instanceof AppError) return undefined; throw error; }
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
      if (result.state !== 'verified') throw pending();
      remember(request, before, result);
    },
    list(request: FastifyRequest): { visible: Map<string,{accessRemainingMs:number;accessScope:string}>; intents: SavedAccessIntent[] } {
      const visible = new Map<string,{accessRemainingMs:number;accessScope:string}>(), intents: SavedAccessIntent[] = [];
      for (const address of request.visitorId ? store.savedAddresses(request.visitorId) : []) {
        const {owner, name, branch} = address;
        const m = store.memberIdentity(request.visitorId!, owner, name);
        if (!m || m.blocked || address.state === 'reopen-required') {
          intents.push({owner,name,...(branch ? {branch}:{}),state:'needs-reimport'});
          continue;
        }
        const proof = checker.current(m);
        if (!proof) { intents.push({owner,name,...(branch ? {branch}:{}),state:'needs-verification'}); continue; }
        const lease = remember(request, m, proof);
        visible.set(key(owner,name),grantMetadata(lease));
      }
      return {visible,intents};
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
      return checker.deadline(capture(request, owner, name).proof);
    },
    run<T>(request: FastifyRequest, owner: string, name: string, work: () => T): T {
      const { member: m, proof } = capture(request, owner, name);
      return withRepositoryFence({
        repository: key(m.owner,m.name),
        dataKey: repositoryDataKey(m),
        assert: () => access.assert(request),
        signal: checker.deadline(proof),
      }, work);
    },
  };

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
