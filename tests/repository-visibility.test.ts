import { deepEqual,equal,notEqual,ok,rejects,throws } from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { openStore } from '../src/server/store/index.ts';
import { createRepositoryProofChecker,type VisibilityBinding,type VisibilityGrant } from '../src/server/jobs/repository-visibility.ts';
import { createPublicGithubClient,GithubError,type GithubRepository } from '../src/server/repositories/github.ts';

const bound=(n=1):VisibilityBinding=>({owner:'example',name:'repo'+n,repositoryId:n,upstreamId:10+n,artifactKey:'artifact-'+n});
const result=(b:VisibilityBinding):GithubRepository=>({owner:b.owner,name:b.name,upstreamId:b.upstreamId,defaultBranch:'main'});
const key=(owner:string,name:string)=>owner+'/'+name;
function fixtures(){
  const rows=new Map<string,VisibilityBinding&{blocked:boolean}>();
  const add=(b:VisibilityBinding)=>rows.set(key(b.owner,b.name),{...b,blocked:false});
  const read=(owner:string,name:string)=>rows.get(key(owner,name));
  const block=(id:number,artifact:string)=>{
    for(const item of rows.values())if(item.repositoryId===id&&item.artifactKey===artifact)item.blocked=true;
  };
  const store={importIdentity:read,blockImportIdentity:block};
  let wall=100_000,tick=0,calls=0;
  let behavior:((owner:string,name:string,signal?:AbortSignal)=>Promise<GithubRepository>)=
    async(owner,name)=>result(read(owner,name)!);
  const github={repository:async(owner:string,name:string,signal?:AbortSignal)=>{
    calls++;return behavior(owner,name,signal);
  }};
  const options={store,github,now:()=>wall,monotonicNow:()=>tick,ttlMs:1000,timeoutMs:50,retryMs:100,maxConcurrent:2,maxChecksPerHour:8,maxProofs:8};
  const checker=createRepositoryProofChecker(options);
  return {add,read,checker,options,calls:()=>calls,advance:(ms:number)=>{wall+=ms;tick+=ms;},wall:(value:number)=>wall=value,tick:(value:number)=>tick=value,
    behavior:(value:typeof behavior)=>behavior=value};
}
function verified(value:Awaited<ReturnType<ReturnType<typeof createRepositoryProofChecker>['acquire']>>):VisibilityGrant{
  if(value.state!=='verified')throw new Error('Expected verified proof, got '+value.state);
  return value;
}

test('passive reads, immutable grant and restart never reuse historical attestation',async()=>{
  const f=fixtures(),b=bound();f.add(b);
  equal(f.checker.current(b),undefined);equal(f.calls(),0);
  const grant=verified(await f.checker.acquire(b));
  equal(f.checker.current(b),grant);equal(await f.checker.acquire(b),grant);equal(f.calls(),1);
  equal(f.checker.isCurrent({...grant}),false,'copied or forged grant has no authority');
  throws(()=>{(grant.binding as VisibilityBinding).upstreamId=7});
  const reopened=createRepositoryProofChecker(f.options);
  equal(reopened.current(b),undefined);equal(reopened.isCurrent(grant),false);
  const fresh=verified(await reopened.acquire(b));notEqual(fresh.epoch,grant.epoch);equal(f.calls(),2);
});
test('parallel same-artifact demands coalesce; fresh cannot borrow an earlier observation',async()=>{
  const f=fixtures(),b=bound();f.add(b);
  let give!:(x:GithubRepository)=>void;f.behavior(async()=>new Promise(resolve=>{give=resolve}));
  const one=f.checker.acquire(b);const others=Array.from({length:10},()=>f.checker.acquire(b));
  equal((await f.checker.acquire(b,{fresh:true})).state,'unavailable');
  equal(f.calls(),1);give(result(b));
  const grant=verified(await one);ok((await Promise.all(others)).every(x=>x===grant));equal(f.calls(),1);
});
test('expiry uses monotonic and wall independently; expired grants never revive',async()=>{
  const f=fixtures(),b=bound();f.add(b);
  const first=verified(await f.checker.acquire(b));const signal=f.checker.deadline(first);
  f.advance(999);equal(f.checker.isCurrent(first),true);
  f.wall(100_100);f.tick(1000);
  equal(f.checker.isCurrent(first),false);equal(signal.aborted,true);
  f.tick(999);equal(f.checker.current(b),undefined);
  f.tick(1_001);const second=verified(await f.checker.acquire(b));f.wall(1_000_000);
  equal(f.checker.isCurrent(second),false);f.wall(100_101);equal(f.checker.current(b),undefined);
});
test('unknown fresh verification does not extend prior grant; positive refresh invalidates its exact version',async()=>{
  const f=fixtures(),b=bound();f.add(b);
  const first=verified(await f.checker.acquire(b));const signal=f.checker.deadline(first);
  f.advance(100);f.behavior(async()=>{throw new GithubError('unknown',503,true);});
  equal((await f.checker.acquire(b,{fresh:true})).state,'unavailable');
  equal(f.checker.current(b),first);equal(f.read(b.owner,b.name)?.blocked,false);equal(signal.aborted,false);
  f.advance(100);f.behavior(async()=>result(b));
  const second=verified(await f.checker.acquire(b,{fresh:true}));
  notEqual(first.version,second.version);equal(f.checker.isCurrent(first),false);equal(signal.aborted,true);
  equal(f.checker.isCurrent(second),true);
});
test('authoritative denied/mismatched identity is sticky for this exact artifact',async()=>{
  const f=fixtures(),b=bound();f.add(b);
  const first=verified(await f.checker.acquire(b));
  f.behavior(async()=>({...result(b),upstreamId:999}));
  equal((await f.checker.acquire(b,{fresh:true})).state,'denied');
  equal(f.read(b.owner,b.name)?.blocked,true);equal(f.checker.isCurrent(first),false);
  equal((await f.checker.acquire(b)).state,'denied');equal(f.calls(),2);
  const replacement={...b,repositoryId:2,artifactKey:'other'};
  f.add(replacement);f.behavior(async()=>{throw new GithubError('private',404,false);});
  equal((await f.checker.acquire(replacement)).state,'denied');equal(f.read(b.owner,b.name)?.blocked,true);
});
test('late observation cannot revoke or authorize replacement at same slug',async()=>{
  const f=fixtures(),b=bound();f.add(b);
  let release!:()=>void;f.behavior(async()=>new Promise<GithubRepository>((_,reject)=>{release=()=>reject(new GithubError('private',404,false))}));
  const attempt=f.checker.acquire(b);await Promise.resolve();
  const next={...b,repositoryId:9,upstreamId:99,artifactKey:'replacement'};
  f.add(next);release();
  equal((await attempt).state,'denied');equal(f.read(b.owner,b.name)?.blocked,false);equal(f.checker.current(next),undefined);
});
test('bounded quota is monotonic, reserves last background slot, no periodic sweep',async()=>{
  const f=fixtures(),limited=createRepositoryProofChecker({...f.options,maxChecksPerHour:2,maxConcurrent:2});
  const a=bound(1),b=bound(2),c=bound(3);[a,b,c].forEach(f.add);
  verified(await limited.acquire(a,{background:true}));
  equal((await limited.acquire(b,{background:true})).state,'unavailable');
  verified(await limited.acquire(b));
  equal((await limited.acquire(c)).state,'unavailable');equal(f.calls(),2);
  f.wall(10_000_000);equal((await limited.acquire(c)).state,'unavailable');
  f.advance(3_600_000);verified(await limited.acquire(c));equal(f.calls(),3);
});
test('429 response pauses distinct repositories and respects reset despite wall-clock jump',async()=>{
  const f=fixtures(),a=bound(1),b=bound(2);[a,b].forEach(f.add);
  f.behavior(async()=>{throw new GithubError('limited',429,true,102);});
  equal((await f.checker.acquire(a)).state,'unavailable');
  f.wall(900_000_000);f.tick(1_999);
  equal((await f.checker.acquire(b)).state,'unavailable');equal(f.calls(),1);
  f.tick(2000);f.behavior(async()=>result(b));
  verified(await f.checker.acquire(b));equal(f.calls(),2);
});
test('timeout aborts transport, still holds actual slot if dependency ignores signal',async()=>{
  const f=fixtures(),a=bound(1),b=bound(2);[a,b].forEach(f.add);
  const limited=createRepositoryProofChecker({...f.options,maxConcurrent:1,timeoutMs:10});
  let release!:(result:GithubRepository)=>void;let signal:AbortSignal|undefined;
  f.behavior(async(_o,_n,s)=>{signal=s;return new Promise(resolve=>release=resolve);});
  equal((await limited.acquire(a)).state,'unavailable');equal(signal?.aborted,true);
  f.advance(101);
  equal((await limited.acquire(b)).state,'unavailable');equal((await limited.acquire(a)).state,'unavailable');equal(f.calls(),1);
  release(result(a));await new Promise<void>(resolve=>setImmediate(resolve));
  equal(limited.current(a),undefined,'late timed-out result never publishes');
  f.behavior(async()=>result(b));verified(await limited.acquire(b));equal(f.calls(),2);
});
test('bounded positive cache eviction requires fresh proof, invalidates outstanding grant',async()=>{
  const f=fixtures(),a=bound(1),b=bound(2);[a,b].forEach(f.add);
  const limited=createRepositoryProofChecker({...f.options,maxProofs:1});
  const first=verified(await limited.acquire(a)),signal=limited.deadline(first);
  verified(await limited.acquire(b));equal(limited.current(a),undefined);equal(signal.aborted,true);equal(f.calls(),2);
});
test('public client sends no auth, forwards signal and does not accept redirect as proof',async()=>{
  let signal:AbortSignal|undefined,headers:HeadersInit|undefined,mode='abort',calls=0;
  const github=createPublicGithubClient({fetch:async(_url,init)=>{
    calls++;signal=init?.signal??undefined;headers=init?.headers;
    if(mode==='abort')return new Promise<Response>((_,reject)=>signal?.addEventListener('abort',()=>reject(signal!.reason),{once:true}));
    return new Response(null,{status:301,headers:{location:'https://example.invalid/private'}});
  }});
  const controller=new AbortController();const p=github.repository('example','repo1',controller.signal);
  controller.abort();await rejects(p);
  ok(signal?.aborted);equal(new Headers(headers).has('authorization'),false);
  mode='redirect';await rejects(github.repository('example','repo1'),(e:unknown)=>e instanceof GithubError&&e.status===502);
  equal(calls,2);
});


test('shared durable reservation covers separate process epochs and unknown attempts',async()=>{
  const f=fixtures(),a=bound(1),b=bound(2),c=bound(3),d=bound(4);[a,b,c,d].forEach(f.add);
  let spent=0,pause=0;const durable={
    ...f.options.store,
    reserveVisibilityCheck:(wall:number,cap:number)=>{
      if(wall<pause)return {reserved:false as const,retryAt:pause};
      if(spent>=cap)return {reserved:false as const,retryAt:wall+3_600_000};
      spent++;return {reserved:true as const};
    },
    pauseVisibilityChecks:(until:number)=>{pause=Math.max(pause,until);},
  };
  const opts={...f.options,store:durable,maxGlobalChecksPerHour:2};
  const first=createRepositoryProofChecker(opts),second=createRepositoryProofChecker(opts);
  verified(await first.acquire(a,{background:true}));
  equal((await second.acquire(b,{background:true})).state,'unavailable');
  f.behavior(async()=>{throw new GithubError('unknown',503,true);});
  equal((await second.acquire(b)).state,'unavailable');
  f.behavior(async(owner,name)=>result(f.read(owner,name)!));
  const restarted=createRepositoryProofChecker(opts);
  equal((await restarted.acquire(c)).state,'unavailable');equal(spent,2);equal(f.calls(),2);
  // A separate mocked budget window: admission of 429 propagates pause before
  // another checker (with no local backoff) can make an actual network request.
  spent=0;pause=0;f.advance(3_600_001);
  const p=createRepositoryProofChecker(opts);f.behavior(async()=>{throw new GithubError('limited',429,true,3705);});
  equal((await p.acquire(d)).state,'unavailable');ok(pause>=3_705_000);
  const fresh=createRepositoryProofChecker(opts);equal((await fresh.acquire(c)).state,'unavailable');
  equal(f.calls(),3);
});
test('same-grant metadata and remaining time are passive and immutable',async()=>{
  const f=fixtures(),b=bound();f.add(b);
  const proof=verified(await f.checker.acquire(b));
  deepEqual(f.checker.repository(proof),result(b));equal(Object.isFrozen(f.checker.repository(proof)),true);
  equal(f.checker.remainingMs(proof),1000);f.advance(37);equal(f.checker.remainingMs(proof),963);equal(f.calls(),1);
  f.tick(1000);equal(f.checker.repository(proof),undefined);equal(f.checker.remainingMs(proof),0);equal(f.calls(),1);
});

test('real SQLite proof reservations are shared across handles and survives reopening',async()=>{
  const root=mkdtempSync(join(tmpdir(),'repo-master-proof-quota-')),db=join(root,'quota.sqlite');
  let a:ReturnType<typeof openStore>|undefined,b:ReturnType<typeof openStore>|undefined;
  try{
    a=openStore(db,[]);b=openStore(db,[]);
    const make=(identity:VisibilityBinding)=>{
      a!.enqueueImport({owner:identity.owner,name:identity.name,defaultBranch:'main',branch:'main',upstreamId:identity.upstreamId},1);
      const actual=a!.importIdentity(identity.owner,identity.name)!;
      return {...identity,repositoryId:actual.repositoryId,artifactKey:actual.artifactKey};
    };
    const [one,two,three]=[bound(1),bound(2),bound(3)].map(make);
    let wall=100_000,tick=0,calls=0,mode:'ok'|'unknown'|'rate'='ok';
    const github={repository:async(owner:string,name:string)=>{
      calls++;
      if(mode==='unknown')throw new GithubError('unknown',503,true);
      if(mode==='rate')throw new GithubError('rate',429,true,Math.floor(wall/1000)+90);
      return result([one,two,three].find(x=>x.owner===owner&&x.name===name)!);
    }};
    const opts={github,now:()=>wall,monotonicNow:()=>tick,ttlMs:1000,timeoutMs:50,retryMs:10,maxGlobalChecksPerHour:2};
    const first=createRepositoryProofChecker({...opts,store:a}),second=createRepositoryProofChecker({...opts,store:b});
    const verifiedOne=verified(await first.acquire(one));
    mode='unknown';equal((await second.acquire(two)).state,'unavailable');
    equal((await first.acquire(three)).state,'unavailable');equal(calls,2);
    a.close();a=undefined;b.close();b=undefined;
    a=openStore(db,[]);
    const restarted=createRepositoryProofChecker({...opts,store:a});
    equal(restarted.current(one),undefined);equal(restarted.isCurrent(verifiedOne),false);
    equal((await restarted.acquire(three)).state,'unavailable');equal(calls,2);
    wall+=3_600_001;tick+=3_600_001;mode='rate';
    equal((await restarted.acquire(three)).state,'unavailable');equal(calls,3);
    b=openStore(db,[]);
    const other=createRepositoryProofChecker({...opts,store:b});
    equal((await other.acquire(one)).state,'unavailable');equal(calls,3);
  }finally{a?.close();b?.close();rmSync(root,{recursive:true,force:true});}
});

function retrySeconds(result:Awaited<ReturnType<ReturnType<typeof createRepositoryProofChecker>['acquire']>>):number {
  if(result.state!=='unavailable')throw new Error('Expected unavailable proof, got '+result.state);
  return result.retryAfterSeconds;
}

test('capacity: four continuously refreshed 5-minute scopes fit one real 48-check hourly budget without artificial process cap',async()=>{
  const root=mkdtempSync(join(tmpdir(),'repo-master-proof-cadence-')),db=join(root,'cadence.sqlite');
  const store=openStore(db,[]);
  try{
    const bind=(n:number):VisibilityBinding=>{
      const x=bound(n);
      store.enqueueImport({owner:x.owner,name:x.name,defaultBranch:'main',branch:'main',upstreamId:x.upstreamId},1);
      return {...x,...store.importIdentity(x.owner,x.name)!};
    };
    const repositories=[1,2,3,4,5].map(bind);
    let wall=100_000,tick=0,calls=0;
    const github={repository:async(owner:string,name:string)=>{
      calls++;return result(repositories.find(x=>x.owner===owner&&x.name===name)!);
    }};
    // Defaults under the real Store: 5 minutes TTL, full durable48.
    const checker=createRepositoryProofChecker({store,github,now:()=>wall,monotonicNow:()=>tick});
    for(let period=0;period<12;period++){
      for(const repo of repositories.slice(0,4)){
        verified(await checker.acquire(repo));
        // Twenty additional visitor opens and passive reads share the same proof.
        for(let visitor=0;visitor<20;visitor++){
          verified(await checker.acquire(repo));ok(checker.current(repo));
        }
      }
      if(period<11){wall+=300_000;tick+=300_000;}
    }
    equal(calls,48);
    equal(retrySeconds(await checker.acquire(repositories[4])),300);
    wall+=299_999;tick+=299_999;equal(retrySeconds(await checker.acquire(repositories[4])),1);equal(calls,48);
    wall++;tick++;verified(await checker.acquire(repositories[4]));equal(calls,49);
  }finally{store.close();rmSync(root,{recursive:true,force:true});}
});

test('capacity: SQLite shared background reserve leaves 12 foreground checks and reports exact kth expiry under mixed load',async()=>{
  const root=mkdtempSync(join(tmpdir(),'repo-master-proof-mixed-cap-')),db=join(root,'quota.sqlite');
  const a=openStore(db,[]),b=openStore(db,[]);
  try{
    const all=Array.from({length:50},(_,i)=>{
      const x=bound(i+1);
      a.enqueueImport({owner:x.owner,name:x.name,defaultBranch:'main',branch:'main',upstreamId:x.upstreamId},1);
      return {...x,...a.importIdentity(x.owner,x.name)!};
    });
    let wall=100_000,tick=0,calls=0;
    const github={repository:async(owner:string,name:string)=>{
      calls++;return result(all.find(x=>x.owner===owner&&x.name===name)!);
    }};
    const opts={github,now:()=>wall,monotonicNow:()=>tick};
    const worker=createRepositoryProofChecker({...opts,store:a}),main=createRepositoryProofChecker({...opts,store:b});
    const advance=(n:number)=>{wall+=n;tick+=n;};
    for(let i=0;i<36;i++){verified(await worker.acquire(all[i],{background:true}));advance(10_000);}
    equal(calls,36);
    equal(retrySeconds(await worker.acquire(all[36],{background:true})),3240);
    // Same process also has foreground capacity despite cached background denial.
    verified(await worker.acquire(all[36]));advance(10_000);
    for(let i=37;i<48;i++){verified(await main.acquire(all[i]));advance(10_000);}
    equal(calls,48);
    equal(retrySeconds(await main.acquire(all[48])),3120);
    // New process has no previous local waits, so exercises durable kth boundary.
    const restarted=createRepositoryProofChecker({...opts,store:a});
    equal(retrySeconds(await restarted.acquire(all[48],{background:true})),3240);
    advance(3_239_999);
    equal(retrySeconds(await restarted.acquire(all[48],{background:true})),1);equal(calls,48);
    advance(1);
    verified(await restarted.acquire(all[48],{background:true}));equal(calls,49);
  }finally{a.close();b.close();rmSync(root,{recursive:true,force:true});}
});

test('retry hints represent actual local backoff, slot wait and bounded long upstream pause',async()=>{
  const f=fixtures(),a=bound(1),b=bound(2);[a,b].forEach(f.add);
  const checker=createRepositoryProofChecker({...f.options,maxConcurrent:1,timeoutMs:10,retryMs:100});
  let release!:(x:GithubRepository)=>void;
  f.behavior(async()=>new Promise(resolve=>{release=resolve;}));
  const pending=checker.acquire(a);
  await Promise.resolve();
  equal(retrySeconds(await checker.acquire(b)),1,'only retry suggestion while slot still busy');
  equal(retrySeconds(await checker.acquire(a,{fresh:true})),1,'fresh cannot join old in-flight check');
  release(result(a));verified(await pending);
  const long=createRepositoryProofChecker({...f.options,retryMs:100});
  f.behavior(async()=>{throw new GithubError('limited',429,true,100_000_000);});
  equal(retrySeconds(await long.acquire(b)),86_400);
  f.advance(86_400_001);
  equal(retrySeconds(await long.acquire(a)),86_400,'public bounded hint never shortens internal high wait');
});
