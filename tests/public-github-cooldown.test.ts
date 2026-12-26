import {equal,ok,rejects} from 'node:assert/strict';
import {test} from 'node:test';
import {createPublicGithubClient,GithubError} from '../src/server/repositories/github.ts';

test('all anonymous operations honor a shared GitHub pause and resume at the advertised time',async t=>{
  const start=2_000_000_000;
  let now=start*1000;
  t.mock.method(Date,'now',()=>now);
  for(const scenario of [
    {status:429,headers:{},minimum:60},
    {status:429,headers:{'x-ratelimit-remaining':'0','x-ratelimit-reset':String(start+10),'retry-after':'75'},minimum:75},
    {status:403,headers:{'x-ratelimit-remaining':'37','x-ratelimit-reset':String(start+3600),'retry-after':'12'},minimum:12},
  ] as const){
    now=start*1000;
    let calls=0,until=0;
    const client=createPublicGithubClient({fetch:async()=>{
      calls++;return calls===1?new Response(null,{status:scenario.status,headers:new Headers(scenario.headers as HeadersInit)}):Response.json([]);
    }});
    await rejects(client.repository('acme','one'),(e:unknown)=>{
      ok(e instanceof GithubError&&e.status===429&&e.retryable&&typeof e.resetAt==='number');
      until=e.resetAt;
      ok(until>=start+scenario.minimum,'never resume earlier than the strongest applicable limit');
      if(scenario.status===403)equal(until,start+12,'nonempty primary quota does not impose a full primary window');
      return true;
    });
    for(const time of [start*1000,until*1000-1]){
      now=time;
      await rejects(client.mergedPulls('acme','two','main',1),(e:unknown)=>
        e instanceof GithubError&&e.status===429&&e.retryable&&e.resetAt===until);
      equal(calls,1,'no transport call on a different method and repository during the pause');
    }
    now=until*1000;
    equal((await client.mergedPulls('acme','two','main',1)).length,0);
    equal(calls,2);
  }
});
