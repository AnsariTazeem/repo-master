/** A browser cache scope is not a credential. Server membership and public proof
 * are rechecked on every protected operation; never keep rendered data after loss. */
export type AccessReason = 'verify' | 'reopen';
export interface ScopedRepository { id: string; accessScope?: string; accessRemainingMs?: number; accessState?: string }
export interface AccessCapture { id: string; scope?: string }
type Lease = {scope:string; deadline:number; started:number; timer:ReturnType<typeof setTimeout>};
const leases = new Map<string,Lease>();
const known = new Set<string>();
const retired = new Set<string>();
const listeners = new Set<(id:string, scope:string | undefined, reason:AccessReason)=>void>();
const key = (id:string) => id.toLowerCase();
const now = () => performance.now();
const tombstone = (id:string, scope:string) => key(id)+'\0'+scope;
export class RepositoryAccessLost extends Error {
  constructor() { super('Verify that this repository is public to continue.'); }
}
export const subscribeRepositoryAccessLoss = (listener:(id:string,scope:string|undefined,reason:AccessReason)=>void) => {
  listeners.add(listener);return () => { listeners.delete(listener); };
};
export function invalidateRepositoryAccess(id:string, reason:AccessReason='verify', expectedScope?:string):void {
  const k=key(id), old=leases.get(k);
  // A late failure from a prior generation must not revoke a fresh explicit open.
  if(expectedScope && old && old.scope!==expectedScope)return;
  const scope=expectedScope ?? old?.scope;
  if(scope)retired.add(tombstone(k,scope));
  known.add(k);
  if(old){clearTimeout(old.timer);leases.delete(k);}
  for(const listener of listeners)listener(k,scope,reason);
}
/** The entire request duration is subtracted: a slow response never stretches a server deadline. */
export function observeRepositoryAccess(repository:ScopedRepository, started:number):boolean {
  if(!repository.accessScope) return !repository.accessState && !known.has(key(repository.id));
  const k=key(repository.id), scope=repository.accessScope, remaining=repository.accessRemainingMs;
  known.add(k);
  if(!Number.isFinite(started)||!Number.isFinite(remaining)||remaining!<=0||remaining!>300_000||
    typeof scope!=='string'||scope.length>128||retired.has(tombstone(k,scope)))return false;
  const old=leases.get(k);
  if(old && old.started>started && old.scope!==scope)return false;
  const deadline=Math.min(started+remaining!,old?.scope===scope?old.deadline:Infinity);
  if(deadline<=now()){invalidateRepositoryAccess(k,'verify',scope);return false;}
  if(old && old.scope!==scope)invalidateRepositoryAccess(k,'verify',old.scope);
  else if(old)clearTimeout(old.timer);
  const timer=setTimeout(()=>invalidateRepositoryAccess(k,'verify',scope),Math.max(0,deadline-now()));
  // Node-based tests should not stay alive until a browser proof expires.
  (timer as unknown as {unref?:()=>void}).unref?.();
  leases.set(k,{scope,deadline,started:Math.max(old?.started??0,started),timer});
  return true;
}
export function reconcileRepositoryAccess(ids:Iterable<string>, started:number):void{
  const shown=new Set([...ids].map(key));
  for(const [id,lease] of leases) if(!shown.has(id)&&started>=lease.started)invalidateRepositoryAccess(id,'verify',lease.scope);
}
export const hasKnownRepositoryAccess=(id:string)=>known.has(key(id));
export function repositoryAccessCurrent(repository:ScopedRepository):boolean {
  if(repository.accessState)return false;
  const k=key(repository.id);
  if(!repository.accessScope)return !known.has(k); // in-memory fixtures predating proof metadata only
  const lease=leases.get(k);
  return lease?.scope===repository.accessScope && now()<lease.deadline;
}
export function captureRepositoryAccess(id:string, expectedScope?:string):AccessCapture {
  const k=key(id),lease=leases.get(k);
  if(expectedScope || known.has(k)){
    if(!lease || (expectedScope&&lease.scope!==expectedScope)||now()>=lease.deadline)throw new RepositoryAccessLost();
    return {id:k,scope:lease.scope};
  }
  return {id:k};
}
export function assertRepositoryAccess(captured:AccessCapture):void {
  if(captured.scope&&!repositoryAccessCurrent({id:captured.id,accessScope:captured.scope}))throw new RepositoryAccessLost();
}
export function checkRepositoryResponse(captured:AccessCapture,response:Response):void{
  const reason=response.headers.get('x-repository-access');
  if(reason==='verify'||reason==='reopen'){
    invalidateRepositoryAccess(captured.id,reason,captured.scope);
    throw new RepositoryAccessLost();
  }
  if(captured.scope&&response.ok&&response.headers.get('x-repository-scope')!==captured.scope){
    invalidateRepositoryAccess(captured.id,'verify',captured.scope);
    throw new RepositoryAccessLost();
  }
  assertRepositoryAccess(captured);
}
export function repositoryIdForPath(path:string):string|undefined{
  const m=/^\/api\/repositories\/([^/?]+)\/([^/?]+)(?:[/?]|$)/.exec(path);
  if(m)try{return decodeURIComponent(m[1])+'/'+decodeURIComponent(m[2]);}catch{}
}
export function expireRepositoryAccess():void {
  for(const [id,l] of leases)if(now()>=l.deadline)invalidateRepositoryAccess(id,'verify',l.scope);
}
