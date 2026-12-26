import { deepStrictEqual, equal, rejects } from 'node:assert/strict';
import { test } from 'node:test';
import { createPublicGithubClient, GithubError } from '../src/server/repositories/github.ts';

const head = 'c'.repeat(40);
const identity = { id: 294, name: 'Widgets', full_name: 'Acme/Widgets', default_branch: 'main', owner: { login: 'Acme' }, private: false, visibility: 'public' };
const response = (body:unknown) => new Response(JSON.stringify(body), {status:200, headers:{'content-type':'application/json'}});
const statusIs = (status:number) => (e:unknown) => e instanceof GithubError && e.status===status;
const get = (body:unknown) => createPublicGithubClient({fetch:async()=>response(body)}).repository('acme','widgets');

test('public repository proof requires an exact anonymous public identity with a stable numeric ID', async () => {
  deepStrictEqual(await get(identity),{owner:'Acme',name:'Widgets',defaultBranch:'main',upstreamId:294});
  for(const id of [undefined,null,0,-2,2.5,Number.MAX_SAFE_INTEGER+1,'294']) await rejects(get({...identity,id}),statusIs(502));
  for(const flags of [{private:true},{visibility:'private'},{visibility:'internal'}])
    await rejects(get({...identity,...flags}),statusIs(404));
  for(const flags of [{visibility:undefined},{private:undefined},{visibility:'unknown'},{full_name:'other/widgets'},{name:'inconsistent'},{name:' invalid '}])
    await rejects(get({...identity,...flags}),statusIs(502));
  for(const moved of [{owner:{login:'elsewhere'},full_name:'elsewhere/Widgets'},{name:'Renamed',full_name:'Acme/Renamed'}]) await rejects(get({...identity,...moved}),statusIs(404));
});

test('public metadata and all downstream reads never send account credentials and never follow redirects',async t=>{
  const before=process.env.GITHUB_TOKEN;
  process.env.GITHUB_TOKEN='fixture-only';
  t.after(()=>{if(before===undefined)delete process.env.GITHUB_TOKEN;else process.env.GITHUB_TOKEN=before;});
  const calls:string[]=[];
  const client=createPublicGithubClient({fetch:async(input,init)=>{
    equal(init?.credentials,'omit');equal(init?.redirect,'manual');equal(init?.cache,'no-store');
    const headers=new Headers(init?.headers); equal(headers.has('authorization'),false);equal(headers.has('cookie'),false);
    equal(headers.get('cache-control'),'no-cache');
    const path=new URL(String(input)).pathname;calls.push(path);
    if(path.endsWith('/widgets')) return response(identity);
    if(path.endsWith('/pulls/1'))return response({number:1,merged_at:'2026-01-01T00:00:00Z',html_url:'https://github.com/Acme/Widgets/pull/1',
      base:{sha:head,ref:'main'},head:{sha:head},commits:1});
    if(path.endsWith('/commits/'+head))return response({sha:head,commit:{message:'One change'},parents:[]});
    return response([]);
  }});
  await client.repository('acme','widgets');
  await client.branchExists('acme','widgets','main');await client.mergedPulls('acme','widgets','main',1);
  await client.pull('acme','widgets',1);await client.commit('acme','widgets',head);await client.pullCommits('acme','widgets',1);
  equal(calls.length,6);equal(client.status?.().authenticated,false);
  for(const code of [301,302,307,308]){
    let requests=0;
    const moved=createPublicGithubClient({fetch:async()=>{requests++;return new Response(null,{status:code,headers:{location:'https://api.github.com/repositories/294'}});}});
    await rejects(moved.repository('acme','widgets'),statusIs(502));equal(requests,1);
  }
});

test('consecutive proofs do not reuse a cached ID or a past public result',async()=>{
  const replies = [identity,{...identity,id:803},{...identity,private:true,visibility:'private'}];
  let i=0;
  const client=createPublicGithubClient({fetch:async()=>response(replies[i++])});
  equal((await client.repository('acme','widgets')).upstreamId,294);
  equal((await client.repository('acme','widgets')).upstreamId,803);
  await rejects(client.repository('acme','widgets'),statusIs(404));equal(i,3);
});

test('a public reader never retries a verification failure with another identity or credential',async()=>{
  for(const [status,limit,expected] of [[429,'0',429],[403,'0',429],[403,'44',403],[404,'44',404],[503,'44',503]] as const){
    let calls=0;
    const client=createPublicGithubClient({fetch:async()=>{calls++;return new Response(null,{status,headers:{'x-ratelimit-remaining':limit}});}});
    await rejects(client.repository('acme','widgets'),statusIs(expected));equal(calls,1);
  }
});

test('a temporary secondary limit respects the requested retry interval even with primary quota remaining', async () => {
  const client = createPublicGithubClient({ fetch: async () => new Response(null, {
    status: 403, headers: { 'retry-after': '12', 'x-ratelimit-remaining': '37' },
  }) });
  const earliest = Math.floor(Date.now() / 1000) + 12;
  await rejects(client.repository('acme', 'widgets'), (e:unknown) =>
    e instanceof GithubError && e.status === 429 && e.retryable && e.resetAt !== undefined && e.resetAt >= earliest);
});
