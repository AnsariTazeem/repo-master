import { randomUUID } from 'node:crypto';
import { GithubError, isRepositoryNamePair } from '../repositories/index.ts';
import type { GithubRepository } from '../repositories/index.ts';
import type { Store } from '../store/index.ts';

type BindingRecord = NonNullable<ReturnType<Store['importIdentity']>>;
type ReadStore = Pick<Store, 'importIdentity' | 'blockImportIdentity'> & {
  reserveVisibilityCheck?: (nowMs:number,maxChecksPerHour:number)=>{reserved:true}|{reserved:false;retryAt:number};
  pauseVisibilityChecks?: (untilMs:number)=>void;
};
export type VisibilityBinding = {
  repositoryId: number; owner: string; name: string; upstreamId: number; artifactKey: string;
};
export type VisibilityGrant = Readonly<{
  state: 'verified'; binding: Readonly<VisibilityBinding>; expiresAt: number; version: number; epoch: string;
}>;
export type VisibilityDecision = VisibilityGrant | { state: 'denied' } | { state: 'unavailable'; retryAfterSeconds: number };
type CheckOptions = { fresh?: boolean; background?: boolean };
type Source = { repository(owner:string,name:string,signal?:AbortSignal):Promise<GithubRepository> };
interface Options {
  store: ReadStore;
  /** The production entry point must supply the shared anonymous public-only client. */
  github: Source;
  now?: () => number;
  monotonicNow?: () => number;
  ttlMs?: number;
  timeoutMs?: number;
  retryMs?: number;
  maxConcurrent?: number;
  maxChecksPerHour?: number;
  maxGlobalChecksPerHour?: number;
  maxProofs?: number;
}
const hour=3_600_000,maxTtl=300_000;
const validInt=(n:number,min:number,max:number)=>Number.isSafeInteger(n)&&n>=min&&n<=max;
const same=(record:BindingRecord|undefined,b:VisibilityBinding):boolean =>
  !!record&&!record.blocked&&record.repositoryId===b.repositoryId&&
  record.upstreamId===b.upstreamId&&record.artifactKey===b.artifactKey;
const valid=(b:VisibilityBinding):boolean =>
  validInt(b.repositoryId,1,Number.MAX_SAFE_INTEGER)&&validInt(b.upstreamId,1,Number.MAX_SAFE_INTEGER)&&
  typeof b.artifactKey==='string'&&b.artifactKey.length>0&&b.artifactKey.length<=128&&
  typeof b.owner==='string'&&typeof b.name==='string'&&isRepositoryNamePair(b.owner,b.name);
// The public value is a bounded suggestion, never a claim that upstream will
// grant access after exactly this interval. Internally a longer pause stays intact.
const unavailable=(waitMs=5000):VisibilityDecision=>({
  state:'unavailable',
  retryAfterSeconds:Math.min(86_400,Math.max(1,Math.ceil((Number.isFinite(waitMs)?waitMs:60_000)/1000))),
});
const backgroundReserve=(cap:number)=>Math.max(1,Math.ceil(cap/4));
const denied={state:'denied'} as const;

/**
 * Only this process's matching public observation can attest an existing immutable artifact.
 * No persisted timestamps confer access after restart, and no passive check spends upstream quota.
 * Keep the same grant across async boundaries; a later proof never extends that original grant.
 */
export function createRepositoryProofChecker({
  store,github,now=Date.now,monotonicNow=()=>performance.now(),
  ttlMs=maxTtl,timeoutMs=12_000,retryMs=60_000,maxConcurrent=2,maxGlobalChecksPerHour=48,
  maxChecksPerHour=store.reserveVisibilityCheck?maxGlobalChecksPerHour:24,maxProofs=512,
}:Options) {
  if(!validInt(ttlMs,1,maxTtl)||!validInt(timeoutMs,1,ttlMs)||!validInt(retryMs,1,hour)||
    !validInt(maxConcurrent,1,16)||!validInt(maxChecksPerHour,1,58)||!validInt(maxGlobalChecksPerHour,1,48)||!validInt(maxProofs,1,10000)||
    (!!store.reserveVisibilityCheck!==!!store.pauseVisibilityChecks))
    throw new Error('Invalid repository verification limits');
  type Proof={grant:VisibilityGrant;metadata:Readonly<GithubRepository>;wallStart:number;tickStart:number;tickDeadline:number;invalidated:AbortController};
  type Clock={wall:number;tick:number};
  const epoch=randomUUID(),proofs=new Map<string,Proof>(),retries=new Map<string,number>();
  const active=new Map<string,Promise<VisibilityDecision>>();
  // Retain transport reservation until real settlement even when an injected or
  // faulty implementation ignores AbortSignal. No unbounded orphan requests.
  const transports=new Map<string,Promise<GithubRepository>>();
  let starts:number[]=[];
  let pauseUntil=0;
  let backgroundPauseUntil=0;
  let epochVersion=0;
  let lastTick=-1;
  const keyFor=(b:VisibilityBinding)=>JSON.stringify([b.owner.toLowerCase(),b.name.toLowerCase(),b.repositoryId,b.upstreamId,b.artifactKey]);
  const read=(b:VisibilityBinding)=>store.importIdentity(b.owner,b.name);
  const remove=(key:string)=>{
    const proof=proofs.get(key);
    if(proof){proof.invalidated.abort();proofs.delete(key);}
  };
  const clock=():Clock|undefined=>{
    const wall=now(),tick=monotonicNow();
    if(!Number.isFinite(wall)||wall<0||!Number.isFinite(tick)||tick<0||tick<lastTick){
      for(const key of proofs.keys())remove(key);
      return undefined;
    }
    lastTick=tick;return {wall,tick};
  };
  const lookup=(b:VisibilityBinding,at:Clock)=>{
    if(!valid(b))return undefined;
    const key=keyFor(b),proof=proofs.get(key);
    if(!proof)return undefined;
    if(!same(read(b),proof.grant.binding)||at.wall<proof.wallStart||at.wall>=proof.grant.expiresAt||
      at.tick<proof.tickStart||at.tick>=proof.tickDeadline){
      remove(key);return undefined;
    }
    // Touch eviction order without changing either clock.
    proofs.delete(key);proofs.set(key,proof);return proof;
  };
  function current(b:VisibilityBinding):VisibilityGrant|undefined {
    const at=clock();return at?lookup(b,at)?.grant:undefined;
  }
  function isCurrent(grant:VisibilityGrant):boolean {
    return grant.epoch===epoch&&current(grant.binding)===grant;
  }
  const repository=(grant:VisibilityGrant):Readonly<GithubRepository>|undefined=>{
    const at=clock();const proof=at&&grant.epoch===epoch?lookup(grant.binding,at):undefined;
    return proof?.grant===grant?proof.metadata:undefined;
  };
  const assertCurrent=(grant:VisibilityGrant):void=>{
    if(!isCurrent(grant))throw new GithubError('The public repository could not be verified. Reopen it to try again.',503,true);
  };
  const remainingMs=(grant:VisibilityGrant):number=>{
    const at=clock();
    const proof=at&&grant.epoch===epoch?lookup(grant.binding,at):undefined;
    if(!at||!proof||proof.grant!==grant)return 0;
    return Math.max(0,Math.floor(Math.min(grant.expiresAt-at.wall,proof.tickDeadline-at.tick)));
  };
  const deadline=(grant:VisibilityGrant):AbortSignal=>{
    const at=clock();
    const proof=at&&grant.epoch===epoch?lookup(grant.binding,at):undefined;
    if(!at||!proof||proof.grant!==grant)return AbortSignal.abort();
    const remaining=Math.max(0,Math.floor(Math.min(grant.expiresAt-at.wall,proof.tickDeadline-at.tick)));
    return AbortSignal.any([proof.invalidated.signal,AbortSignal.timeout(remaining)]);
  };
  const rememberRetry=(key:string,until:number,at:Clock)=>{
    for(const [k,v] of retries)if(v<=at.tick)retries.delete(k);
    // Bound failure bookkeeping without evicting retry backoffs and admitting a flood.
    if(retries.size>=maxProofs&&!retries.has(key))pauseUntil=Math.max(pauseUntil,until);
    else retries.set(key,until);
  };
  function block(binding:VisibilityBinding,key:string):VisibilityDecision{
    // The store fences the exact artifact. Never delete or block a replacement at the same slug.
    store.blockImportIdentity(binding.repositoryId,binding.artifactKey);
    remove(key);return denied;
  }
  async function acquire(input:VisibilityBinding,options:CheckOptions={}):Promise<VisibilityDecision>{
    const at=clock();
    if(!at||!valid(input))return unavailable(retryMs);
    // Freeze the caller's binding before any await.
    const binding:VisibilityBinding=Object.freeze({...input});
    if(!same(read(binding),binding))return denied;
    const key=keyFor(binding);
    const cached=lookup(binding,at)?.grant;
    if(cached&&!options.fresh)return cached;
    // Fresh/postcondition checks must start after the caller's operation, not
    // join a previous request's observation. A bounded retry is intentional.
    const already=active.get(key);
    if(already){
      if(options.fresh)return unavailable(timeoutMs);
      const result=await already;
      if(result.state!=='verified')return result;
      return current(binding)??(same(read(binding),binding)?unavailable():denied);
    }
    starts=starts.filter(t=>at.tick-t<hour);
    // The durable table shares one 48/hour proof budget across all server and
    // worker processes. Keep a per-process monotonic ceiling as a second defense
    // against local clock jumps, not an artificial 24/hour production bottleneck.
    const localCap=Math.min(maxChecksPerHour,maxGlobalChecksPerHour);
    const localAllowance=localCap-(options.background?backgroundReserve(localCap):0);
    const globalAllowance=maxGlobalChecksPerHour-(options.background?backgroundReserve(maxGlobalChecksPerHour):0);
    const concurrencyAllowance=maxConcurrent-(options.background?1:0);
    const quotaWait=localAllowance<1?hour:starts.length>=localAllowance
      ?starts[starts.length-localAllowance]+hour-at.tick:0;
    // Transport settlement after its timeout is not guaranteed. Retry guidance
    // is conservative, and a still-running transport always keeps its slot.
    const noSlot=transports.size>=concurrencyAllowance||transports.has(key);
    const slotWait=noSlot?([...transports.keys()].some(k=>!active.has(k))?retryMs:timeoutMs):0;
    const wait=Math.max(0,pauseUntil-at.tick,options.background?backgroundPauseUntil-at.tick:0,
      (retries.get(key)??0)-at.tick,quotaWait,slotWait,globalAllowance<1?hour:0);
    if(wait>0||localAllowance<1||globalAllowance<1||noSlot)return unavailable(wait||retryMs);
    // Reserve before calling the network. Background waits leave at least one
    // quarter of the durable budget available to explicit visitor requests.
    // Failed and uncertain checks consume their receipt, never a refund.
    if(store.reserveVisibilityCheck){
      try{
        const reservation=store.reserveVisibilityCheck(at.wall,globalAllowance);
        if(!reservation.reserved){
          const delay=Number.isSafeInteger(reservation.retryAt)&&reservation.retryAt>at.wall
            ?reservation.retryAt-at.wall:retryMs;
          if(options.background)backgroundPauseUntil=Math.max(backgroundPauseUntil,at.tick+delay);
          else pauseUntil=Math.max(pauseUntil,at.tick+delay);
          return unavailable(delay);
        }
      }catch{return unavailable(retryMs);}
    }
    starts.push(at.tick);
    const controller=new AbortController();
    let timer:ReturnType<typeof setTimeout>|undefined;
    const source=Promise.resolve().then(()=>github.repository(binding.owner,binding.name,controller.signal));
    transports.set(key,source);
    const settled=()=>{if(transports.get(key)===source)transports.delete(key);};
    void source.then(settled,settled);
    const running=(async():Promise<VisibilityDecision>=>{
      let result:GithubRepository;
      try{
        result=await Promise.race([
          source,
          new Promise<never>((_,reject)=>{
            timer=setTimeout(()=>{controller.abort();reject(new GithubError('GitHub verification timed out.',503,true));},timeoutMs);
          }),
        ]);
      }catch(error){
        const end=clock();if(!end)return unavailable(retryMs);
        if(!same(read(binding),binding))return denied;
        if(error instanceof GithubError&&error.status===404)return block(binding,key);
        let retryAt=end.tick+retryMs;
        if(error instanceof GithubError&&error.status===429){
          if(typeof error.resetAt==='number'&&Number.isSafeInteger(error.resetAt)&&error.resetAt>0){
            // Convert a wall-clock upstream timestamp into one monotonic backoff.
            retryAt=Math.max(retryAt,end.tick+Math.max(0,error.resetAt*1000-end.wall));
          }
          pauseUntil=Math.max(pauseUntil,retryAt);
          try{store.pauseVisibilityChecks?.(Math.ceil(end.wall+retryAt-end.tick));}catch{/* keep local backoff; unconfirmed shared pause never grants access */}
        }
        rememberRetry(key,retryAt,end);return unavailable(Math.max(retryAt,pauseUntil)-end.tick);
      }finally{clearTimeout(timer);}
      const end=clock();
      if(!end)return unavailable(retryMs);
      if(!same(read(binding),binding))return denied;
      if(end.wall<at.wall||end.wall-at.wall>=ttlMs||end.tick-at.tick>=ttlMs){
        rememberRetry(key,end.tick+retryMs,end);return unavailable(Math.max(retryMs,pauseUntil-end.tick));
      }
      if(!result||typeof result.owner!=='string'||typeof result.name!=='string'||
        !validInt(result.upstreamId??0,1,Number.MAX_SAFE_INTEGER)||typeof result.defaultBranch!=='string'||
        !result.defaultBranch||result.defaultBranch.length>255||/[\x00-\x1f\x7f]/.test(result.defaultBranch)){
        rememberRetry(key,end.tick+retryMs,end);return unavailable(Math.max(retryMs,pauseUntil-end.tick));
      }
      if(result.owner.toLowerCase()!==binding.owner.toLowerCase()||result.name.toLowerCase()!==binding.name.toLowerCase()||
        result.upstreamId!==binding.upstreamId)return block(binding,key);
      const grant:VisibilityGrant=Object.freeze({state:'verified',binding,
        expiresAt:at.wall+ttlMs,version:++epochVersion,epoch});
      remove(key);
      const metadata=Object.freeze({owner:result.owner,name:result.name,defaultBranch:result.defaultBranch,upstreamId:binding.upstreamId});
      proofs.set(key,{grant,metadata,wallStart:at.wall,tickStart:at.tick,tickDeadline:at.tick+ttlMs,invalidated:new AbortController()});
      if(proofs.size>maxProofs){const oldest=proofs.keys().next().value;if(oldest!==undefined)remove(oldest);}
      return grant;
    })();
    active.set(key,running);
    try{
      const result=await running;
      // An unknown fresh observation cannot report an older cached proof as fresh.
      if(result.state!=='verified')return result;
      return current(binding)??(same(read(binding),binding)?unavailable():denied);
    }finally{if(active.get(key)===running)active.delete(key);}
  }
  return {acquire,current,isCurrent,assertCurrent,deadline,remainingMs,repository};
}
export type RepositoryProofChecker=ReturnType<typeof createRepositoryProofChecker>;


export type VisibilityChecker=RepositoryProofChecker;
