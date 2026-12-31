import { deepStrictEqual, equal, ok } from 'node:assert/strict';
import { test } from 'node:test';
import fastify from 'fastify';
import { createApp } from '../src/server/app.ts';
import type { ImportSummary } from '../src/server/jobs/index.ts';
import { registerRepositoryAccess, type RepositoryAccessOptions } from '../src/server/http/repository-access.ts';
import { registerErrorHandler } from '../src/server/http/errors.ts';
import { registerVisitors } from '../src/server/http/visitor.ts';
import { newVisitorId, visitorCookieName } from '../src/server/visitors/index.ts';
import { assertRepositoryFence } from '../src/server/access/index.ts';
import type { VisibilityGrant } from '../src/server/jobs/repository-visibility.ts';
import type { AccessMemberIdentity } from '../src/server/store/repository-lifecycle.ts';

const base = '/api/repositories/acme/widgets';
const owner = 'acme', name = 'widgets';
const visitor = newVisitorId(), other = newVisitorId();
const cookie = (id:string) => ({cookie:`${visitorCookieName}=${id}`});
const binding: AccessMemberIdentity = {owner,name,repositoryId:1,artifactKey:'01234567-1234-1234-1234-0123456789ab',upstreamId:7,blocked:false,membershipEpoch:1};

function setup(both=false) {
  let now = 1000, checks = 0, served = 0, version = 0, epoch = 1, saved = true, bound = true;
  let grant: VisibilityGrant | undefined;
  let currentBinding=binding;
  let retryAfter:number|undefined;
  const allowed=(id:string)=>id===visitor||(both&&id===other);
  let signal = new AbortController();
  let entered: (()=>void) | undefined, finish: Promise<void> | undefined;
  const isCurrent = (g:VisibilityGrant) => g === grant && now < g.expiresAt && bound;
  const options:RepositoryAccessOptions = {
    store:{
      memberIdentity(id,o,n) {return allowed(id) && o===owner && n===name && saved && bound ? {...currentBinding,membershipEpoch:id===visitor?epoch:100} : undefined;},
      savedAddresses(id) {return allowed(id) && saved ? [{owner,name,state:bound?'bound':'reopen-required'}] : [];},
    },
    checker:{
      current: () => grant && isCurrent(grant) ? grant : undefined,
      async acquire(m,opts) {
        if(retryAfter!==undefined)return {state:'unavailable',retryAfterSeconds:retryAfter};
        if (!opts?.fresh && grant && isCurrent(grant)) return grant;
        checks++;
        signal.abort();
        signal = new AbortController();
        version++;
        grant = {state:'verified',binding:m,epoch:'fixture',version,expiresAt:now+1000};
        return grant;
      },
      isCurrent,
      deadline: () => signal.signal,
      remainingMs: g => isCurrent(g) ? g.expiresAt-now : 0,
    }
  };
  const app=fastify();
  registerVisitors(app);registerErrorHandler(app);
  const access=registerRepositoryAccess(app, options);
  app.get('/api/repositories',request=>{
    const result=access.list(request);
    return {visible:[...result.visible],intents:result.intents};
  });
  app.post('/api/repositories/:owner/:name/access',async request=>{
    await access.verify(request,owner,name);
    return {state:'verified'};
  });
  app.get('/api/repositories/:owner/:name/marker',async (request,reply)=>{
    assertRepositoryFence(); served++;
    if (entered && finish) {entered(); await finish;}
    // Intentionally omit a handler-side postcheck: the common HTTP fence must
    // still prevent encoded content or a stale 304 from reaching the browser.
    reply.header('etag','"fixture"').header('content-encoding','gzip').header('server-timing','fixture').header('cache-control','private, no-cache');
    if (request.headers['if-none-match']) return reply.code(304).send();
    if (request.headers['x-encoded-fixture']) return reply.type('application/json').send(Buffer.from('retained-source'));
    reply.removeHeader('content-encoding');
    return {marker:'retained-source'};
  });
  return {app,access,options,get member(){return {...currentBinding,membershipEpoch:epoch};},get counts(){return {checks,served}},set now(n:number){now=n;},set bound(b:boolean){bound=b;},set saved(b:boolean){saved=b;},set retryAfter(n:number|undefined){retryAfter=n;},
    replaceMembership(){epoch++;},
    replaceArtifact(){
      epoch++;
      currentBinding={...binding,repositoryId:2,upstreamId:8,artifactKey:'01234567-1234-1234-1234-0123456789ac'};
    },
    renew: (fresh=true)=>options.checker.acquire(currentBinding,{fresh}),
    hold(){
      let release!:()=>void;
      finish = new Promise(r=>{release=r});
      const started = new Promise<void>(r=>{entered=r});
      return {started, release};
    },
    get: (suffix:string,headers:Record<string,string>={})=>app.inject({url:base+suffix,headers:{...cookie(visitor),...headers}}),
    getFor: (id:string,suffix:string)=>app.inject({url:base+suffix,headers:cookie(id)}),
    verify: (id=visitor)=>app.inject({method:'POST',url:base+'/access',headers:cookie(id)}),
  };
}

test('cached route and collection remain passive; only explicit member verification grants content',async t=>{
  const s=setup();t.after(()=>s.app.close());
  const prior=await s.get('/marker');
  equal(prior.statusCode,503);equal(prior.headers['x-repository-access'],'verify');
  equal((await s.verify(other)).statusCode,404);
  const unopened=await s.app.inject({url:'/api/repositories',headers:cookie(visitor)});
  deepStrictEqual(unopened.json().intents,[{owner,name,state:'needs-verification'}]);
  deepStrictEqual(s.counts,{checks:0,served:0});
  equal((await s.verify()).statusCode,200);
  equal((await s.verify()).statusCode,200);
  const first=await s.get('/marker');
  equal(first.statusCode,200);equal(first.headers['cache-control'],'private, no-store');
  const a=first.headers['x-repository-scope'];ok(typeof a==='string');
  const collection=await s.app.inject({url:'/api/repositories',headers:cookie(visitor)});
  equal(collection.json().visible[0][1].accessScope,a);
  ok(collection.json().visible[0][1].accessRemainingMs>0&&collection.json().visible[0][1].accessRemainingMs<=1000);
  equal((await s.get('/marker',{'if-none-match':'"fixture"'})).statusCode,304);
  deepStrictEqual(s.counts,{checks:1,served:2});
  s.now=2000;
  equal((await s.get('/marker',{'if-none-match':'"fixture"'})).statusCode,503);
  deepStrictEqual(s.counts,{checks:1,served:2});
  s.bound=false;
  const retained=await s.app.inject({url:'/api/repositories',headers:cookie(visitor)});
  deepStrictEqual(retained.json(),{visible:[],intents:[{owner,name,state:'needs-reimport'}]});
  equal((await s.get('/marker')).headers['x-repository-access'],'reopen');
  equal((await s.verify()).statusCode,409);
  deepStrictEqual(s.counts,{checks:1,served:2});
});

for(const race of ['expiry','membership replacement','fresh verification','visitor nonce replacement'] as const) {
  test(`original grant cannot publish a late conditional response after ${race}`,async t=>{
    const s=setup();t.after(()=>s.app.close());
    equal((await s.verify()).statusCode,200);
    const h=s.hold(), result=s.get('/marker',{'if-none-match':'"fixture"'});
    await h.started;
    if (race==='expiry') s.now=2000;
    else if (race==='membership replacement') s.replaceMembership();
    else if(race==='fresh verification')equal((await s.renew()).state,'verified');
    else equal((await s.verify()).statusCode,200);
    h.release();
    const late=await result;
    equal(late.statusCode,503);
    equal(late.headers['x-repository-access'],'verify');
    equal(late.headers.etag,undefined);
    equal(late.headers['content-encoding'],undefined);
    equal(late.headers['server-timing'],undefined);
    ok(!late.body.includes('retained-source'));
    ok(typeof late.json().error==='string');
  });
}

test('late pre-encoded source payload is replaced rather than emitted',async t=>{
  const s=setup();t.after(()=>s.app.close());
  equal((await s.verify()).statusCode,200);
  const h=s.hold(),result=s.get('/marker',{'x-encoded-fixture':'1'});
  await h.started;
  s.bound=false;
  h.release();
  const late=await result;
  equal(late.statusCode,409);
  equal(late.headers['x-repository-access'],'reopen');
  equal(late.headers['content-encoding'],undefined);
  equal(late.headers.etag,undefined);
  ok(!late.body.includes('retained-source'));
  ok(typeof late.json().error==='string');
});

test('implicit HEAD cannot bypass the same passive proof gate',async t=>{
  const s=setup();t.after(()=>s.app.close());
  const head=()=>s.app.inject({method:'HEAD',url:base+'/marker',headers:cookie(visitor)});
  equal((await head()).statusCode,503);
  deepStrictEqual(s.counts,{checks:0,served:0});
  equal((await s.verify()).statusCode,200);
  equal((await head()).statusCode,200);
  s.now=2000;
  const denied=await head();
  equal(denied.statusCode,503);equal(denied.body,'');
  deepStrictEqual(s.counts,{checks:1,served:1});
});

test('worker proof renewal does not silently renew expired visitor access',async t=>{
  const s=setup(); t.after(()=>s.app.close());
  equal((await s.verify()).statusCode,200);
  const old=(await s.get('/marker')).headers['x-repository-scope'];
  s.now=2000;
  equal((await s.renew()).state,'verified');
  const passive=await s.app.inject({url:'/api/repositories',headers:cookie(visitor)});
  deepStrictEqual(passive.json(),{visible:[],intents:[{owner,name,state:'needs-verification'}]});
  equal((await s.get('/marker')).statusCode,503);
  const before=s.counts.checks;
  equal((await s.verify()).statusCode,200);
  equal(s.counts.checks,before);
  const fresh=await s.get('/marker');
  equal(fresh.statusCode,200);
  ok(fresh.headers['x-repository-scope']!==old);
});

test('shared repository proof does not grant access to another saved member; explicit nonce rotates independently',async t=>{
  const s=setup(true); t.after(()=>s.app.close());
  equal((await s.verify(visitor)).statusCode,200);
  const a=(await s.get('/marker')).headers['x-repository-scope'];
  equal((await s.getFor(other,'/marker')).statusCode,503);
  const passive=await s.app.inject({url:'/api/repositories',headers:cookie(other)});
  deepStrictEqual(passive.json(),{visible:[],intents:[{owner,name,state:'needs-verification'}]});
  equal((await s.verify(other)).statusCode,200);
  const b=(await s.getFor(other,'/marker')).headers['x-repository-scope'];
  ok(typeof b==='string'&&a!==b);
  equal((await s.verify(visitor)).statusCode,200);
  const newer=(await s.get('/marker')).headers['x-repository-scope'];
  ok(newer!==a);
  equal((await s.getFor(other,'/marker')).headers['x-repository-scope'],b);
  equal(s.counts.checks,1);
});

for(const race of ['artifact replacement','membership replacement','expired proof','exact original','missing evidence'] as const){
  test(`actual import response preserves original publication evidence: ${race}`,async t=>{
    const s=setup();t.after(()=>s.app.close());
    const app=createApp({
      repositoryAccess:s.options,
      visitors:{
        members:()=>new Set([`${owner}/${name}`]),
        add:()=>true,remove:()=>true,pruneVisitors:()=>0,
      },
      imports:{
        loadOlder:()=>{throw new Error('Unexpected older import');},
        async submit():Promise<ImportSummary>{
          const grant=await s.renew(false);
          if(grant.state!=='verified')throw new Error('fixture');
          const original=s.member;
          // Intentionally enumerable here: HTTP must strip private evidence even
          // for a nonstandard adapter.
          const summary:ImportSummary={id:`${owner}/${name}`,owner,name,status:'queued',
            defaultBranch:'retained-old-branch',branch:'retained-old-branch',
            failureReason:'retained-only-failure',
            ...(race==='missing evidence'?{}:{verifiedAccess:{binding:original,membershipEpoch:original.membershipEpoch,grant,branch:'retained-old-branch',confirmBranch:()=>true}})};
          if(race==='artifact replacement'){s.replaceArtifact();await s.renew();}
          if(race==='membership replacement')s.replaceMembership();
          if(race==='expired proof')s.now=2000;
          return summary;
        },
      },
    });
    t.after(()=>app.close());
    const result=await app.inject({method:'POST',url:'/api/repositories',headers:cookie(visitor),payload:{url:'https://github.com/acme/widgets'}});
    equal(result.statusCode,202);
    const repo=result.json().repository;
    equal(repo.verifiedAccess,undefined);
    ok(!result.body.includes(binding.artifactKey));
    if(race==='exact original'){
      ok(typeof repo.accessScope==='string');
      equal(repo.defaultBranch,'retained-old-branch');
      const repeat=await app.inject({method:'POST',url:'/api/repositories',headers:cookie(visitor),payload:{url:'https://github.com/acme/widgets',pullNumber:9}});
      equal(repeat.statusCode,202);
      equal(repeat.json().repository.accessScope,repo.accessScope);
      equal(s.counts.checks,1);
    }else{
      equal(repo.accessState,'needs-verification');
      equal(repo.accessScope,undefined);
      equal(repo.defaultBranch,'');
      equal(repo.failureReason,undefined);
      ok(!result.body.includes('retained-old-branch'));
    }
  });
}

test('explicit verification exposes only bounded checker retry hint',async t=>{
  const s=setup(); t.after(()=>s.app.close());
  s.retryAfter=3240;
  const result=await s.verify();
  equal(result.statusCode,503);
  equal(result.headers['retry-after'],'3240');
  equal(result.headers['x-repository-access'],'verify');
  deepStrictEqual(Object.keys(result.json()),['error']);
  equal((await s.get('/marker')).headers['retry-after'],'5');
});
