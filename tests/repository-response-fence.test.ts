import { deepStrictEqual, equal, ok } from 'node:assert/strict';
import { test } from 'node:test';
import fastify from 'fastify';
import { registerRepositoryAccess, type RepositoryAccessOptions } from '../src/server/http/repository-access.ts';
import { registerErrorHandler } from '../src/server/http/errors.ts';
import { registerVisitors } from '../src/server/http/visitor.ts';
import { newVisitorId, visitorCookieName } from '../src/server/visitors/index.ts';
import { assertRepositoryFence } from '../src/server/repositories/operation-scope.ts';
import type { VisibilityGrant } from '../src/server/jobs/repository-visibility.ts';
import type { AccessMemberIdentity } from '../src/server/store/repository-lifecycle.ts';

const base = '/api/repositories/acme/widgets';
const owner = 'acme', name = 'widgets';
const visitor = newVisitorId(), other = newVisitorId();
const cookie = (id:string) => ({cookie:`${visitorCookieName}=${id}`});
const binding: AccessMemberIdentity = {owner,name,repositoryId:1,artifactKey:'01234567-1234-1234-1234-0123456789ab',upstreamId:7,blocked:false,membershipEpoch:1};

function setup() {
  let now = 1000, checks = 0, served = 0, version = 0, epoch = 1, saved = true, bound = true;
  let grant: VisibilityGrant | undefined;
  let signal = new AbortController();
  let entered: (()=>void) | undefined, finish: Promise<void> | undefined;
  const isCurrent = (g:VisibilityGrant) => g === grant && now < g.expiresAt && bound;
  const options:RepositoryAccessOptions = {
    store:{
      memberIdentity(id,o,n) {return id===visitor && o===owner && n===name && saved && bound ? {...binding,membershipEpoch:epoch} : undefined;},
      savedAddresses(id) {return id===visitor && saved ? [{owner,name,state:bound?'bound':'reopen-required'}] : [];},
    },
    checker:{
      current: () => grant && isCurrent(grant) ? grant : undefined,
      async acquire(m,opts) {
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
  return {app,access,get counts(){return {checks,served}},set now(n:number){now=n;},set bound(b:boolean){bound=b;},set saved(b:boolean){saved=b;},
    replaceMembership(){epoch++;},
    renew: ()=>options.checker.acquire(binding,{fresh:true}),
    hold(){
      let release!:()=>void;
      finish = new Promise(r=>{release=r});
      const started = new Promise<void>(r=>{entered=r});
      return {started, release};
    },
    get: (suffix:string,headers:Record<string,string>={})=>app.inject({url:base+suffix,headers:{...cookie(visitor),...headers}}),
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
  equal(collection.json().visible[0][1].accessRemainingMs,1000);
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

for(const race of ['expiry','membership replacement','fresh verification'] as const) {
  test(`original grant cannot publish a late conditional response after ${race}`,async t=>{
    const s=setup();t.after(()=>s.app.close());
    equal((await s.verify()).statusCode,200);
    const h=s.hold(), result=s.get('/marker',{'if-none-match':'"fixture"'});
    await h.started;
    if (race==='expiry') s.now=2000;
    else if (race==='membership replacement') s.replaceMembership();
    else equal((await s.renew()).state,'verified');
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
