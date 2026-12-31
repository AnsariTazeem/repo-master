import assert from 'node:assert/strict';
import { mkdirSync, renameSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { repositoryDataKey, withRepositoryFence } from '../src/server/access/index.ts';
import { createApp, type AppOptions } from '../src/server/app.ts';
import { registerLocalGitCheckout } from '../src/server/git/public-fetch-policy.ts';
import type { GraphStore } from '../src/server/indexing/index.ts';
import { createRepositoryProofChecker } from '../src/server/jobs/repository-visibility.ts';
import { createPublicGithubClient, type RepositoryRecord } from '../src/server/repositories/index.ts';
import { retrieveEvidence, retrieveRevisionEvidence } from '../src/server/retrieval/index.ts';
import { openStore } from '../src/server/store/index.ts';
import { newVisitorId, visitorCookieName } from '../src/server/visitors/index.ts';
import { createMergeRepo } from './support/merge-repo.ts';
import { mockGithubFetch } from './support/mock-github.ts';

const before='a'.repeat(40), landed='b'.repeat(40);
const artifactKey='11111111-1111-4111-8111-111111111111';
const repositoryId='acme/app';
const binding={owner:'acme',name:'app',artifactKey};
const cookie=(visitor:string)=>({cookie:visitorCookieName+'='+visitor});

test('strict selected retrieval reads the exact current member without catalogue hydration or invalid pin admission',async t=>{
  const store=openStore(':memory:',[],{verifiedRuntime:true});
  const queued=store.enqueueImport({owner:'acme',name:'app',defaultBranch:'main',upstreamId:701},1);
  store.saveMerge(queued.repositoryId,{number:7,url:'fixture',before,landed,status:'ready'},false);
  store.saveMerge(queued.repositoryId,{number:8,url:'fixture',before,landed,status:'queued',reason:'Fixture queued'});
  store.saveMerge(queued.repositoryId,{number:9,url:'fixture',before:'HEAD',landed,status:'ready'});
  store.saveMerge(queued.repositoryId,{number:10,url:'fixture',before,landed:'c'.repeat(64),status:'partial'});
  store.saveMerge(queued.repositoryId,{number:11,url:'fixture',before,landed,status:'failed',reason:'Fixture failed'});
  const visitor=newVisitorId(),stranger=newVisitorId(),identity=store.accessIdentity('acme','app');
  assert.ok(identity&&store.addBound(visitor,identity));
  const remote=mockGithubFetch({'/repos/acme/app':{id:701,owner:{login:'acme'},name:'app',full_name:repositoryId,default_branch:'main',private:false,visibility:'public'}});
  const checker=createRepositoryProofChecker({store,github:createPublicGithubClient({fetch:remote.fetch}),ttlMs:60_000,timeoutMs:5000,retryMs:1});
  const effects:string[]=[];
  let removeOnQueue=false;
  const queue:NonNullable<AppOptions['queue']>={
    requestEmbedding(owner,name){effects.push('embed '+owner+'/'+name);if(removeOnQueue)assert.ok(store.remove(visitor,owner,name));},
    prioritize(_owner,_name,number){effects.push('priority '+number);},
    reindexStale(){throw Error('unexpected index refresh');},
    health(){throw Error('unexpected queue health');},
  };
  const app=createApp({store,visitors:store,repositoryAccess:{store,checker},queue});
  t.after(async()=>{await app.close();store.close();});
  t.mock.method(globalThis,'fetch',async()=>{throw Error('External fetch is forbidden in this fixture.');});
  const grant=await app.inject({method:'POST',url:'/api/repositories/acme/app/access',headers:cookie(visitor)});
  assert.equal(grant.statusCode,200,grant.body);
  const checked=remote.calls.length;
  store.repositories=()=>{throw Error('Full catalogue must not run for selected retrieval');};
  const ask=(merge:number,who=visitor)=>app.inject({method:'POST',url:'/api/retrieve',headers:cookie(who),
    payload:{repository:repositoryId,merge,question:'fixture',ranker:'baseline'}});
  for(const [number,reason] of [[7,'No local Git data is available for acme/app.'],[8,'Fixture queued'],[11,'Fixture failed']] as const){
    const result=await ask(number);
    assert.equal(result.statusCode,200,result.body);
    assert.equal(result.json().merge,number);assert.equal(result.json().state,'unavailable');assert.equal(result.json().reason,reason);
  }
  assert.deepEqual(effects,['embed acme/app','priority 7','embed acme/app','priority 8','embed acme/app','priority 11']);
  effects.length=0;
  for(const number of [9,10]){
    const result=await ask(number);
    assert.equal(result.statusCode,200,result.body);
    assert.deepEqual(result.json(),{repository:repositoryId,merge:number,question:'fixture',limit:10,state:'unavailable',reason:'The pinned revisions could not be read from the local Git data.'});
  }
  assert.equal((await ask(99)).statusCode,404);
  assert.equal((await ask(7,stranger)).statusCode,404);
  assert.deepEqual(effects,[]);assert.equal(remote.calls.length,checked);
  // Loss inside the first callback cannot authorize another queue callback or evidence.
  removeOnQueue=true;
  const revoked=await ask(7);
  assert.ok([404,409,503].includes(revoked.statusCode),revoked.body);
  assert.deepEqual(effects,['embed acme/app']);
  assert.ok(!('evidence' in revoked.json()));assert.ok(!revoked.body.includes(landed));
  assert.equal(remote.calls.length,checked);
});

test('whole history keeps every ready comparison and freezes its original pins before admission',async t=>{
  const fixture=createMergeRepo(t,{'a.txt':'original\n'},{'a.txt':'neutral\n'},{'a.txt':'distinctive17\n'});
  const all=fixture.repository([...Array.from({length:16},(_,i):[number,number,number]=>[i+1,0,1]),[17,1,2]]);
  const result=await retrieveEvidence(all,undefined,'distinctive17',5,{gitRoot:fixture.root,ranker:'baseline'});
  assert.ok(result.state==='available');
  assert.deepEqual(result.coverage.merges,Array.from({length:17},(_,i)=>i+1));
  assert.ok(result.evidence.some(item=>item.merge===17&&item.commit===fixture.commits[2]&&item.text.includes('distinctive17')));
  const repository=fixture.repository([[2,0,1],[1,0,1]]);
  const ask=(onAdmitted?:()=>void)=>retrieveEvidence(repository,undefined,'neutral',5,{gitRoot:fixture.root,ranker:'baseline',onAdmitted});
  const original=await ask();
  assert.equal(original.state,'available');
  const mutated=await ask(()=>{
    Object.assign(repository.merges[0],{number:99,before:fixture.commits[1],landed:fixture.commits[2]});
    repository.merges.length=0;
  });
  assert.deepEqual(mutated,original);
});

for(const loss of ['revoked','cancelled'] as const)test(loss+' before admission cannot start queue or provider',async()=>{
  let revoked=false,calls=0;
  const error=Error(loss),controller=new AbortController();
  const repository:RepositoryRecord={...binding,defaultBranch:'main',get merges(){
    if(loss==='revoked')revoked=true;else controller.abort(error);
    return [{number:7,url:'fixture',before,landed}];
  }};
  await assert.rejects(withRepositoryFence({
    repository:repositoryId,dataKey:repositoryDataKey(binding),signal:controller.signal,
    assert(){if(revoked)throw error;},
  },()=>retrieveEvidence(repository,undefined,'fixture',1,{
    onAdmitted(){calls++;},
    get graph():never{throw Error('Started collection');},
    get semantic():never{throw Error('Started search');},
  })),cause=>cause===error);
  assert.equal(calls,0);
});

test('same-address replacement does not borrow the captured fence or queue',async()=>{
  let calls=0;
  const repository={...binding,artifactKey:'22222222-2222-4222-8222-222222222222',defaultBranch:'main',merges:[]};
  await assert.rejects(withRepositoryFence({repository:repositoryId,dataKey:repositoryDataKey(binding),assert(){}},
    ()=>retrieveEvidence(repository,undefined,'fixture',1,{onAdmitted(){calls++;}})),/original identity/);
  assert.equal(calls,0);
});

test('revocation after merge semantic response cannot reach reranking or return evidence',async t=>{
  const fixture=createMergeRepo(t,{'a.txt':'before\n'},{'a.txt':'helper\n'});
  const checkout=join(fixture.root,'.public-imports',artifactKey,'acme','app.git');
  mkdirSync(dirname(checkout),{recursive:true});renameSync(join(fixture.root,'acme','app.git'),checkout);
  t.after(registerLocalGitCheckout(checkout));
  const repository={...fixture.repository([[7,0,1]]),artifactKey};
  const saved=process.env.SIE_API_KEY;process.env.SIE_API_KEY='fixture-local-only';
  t.after(()=>{if(saved===undefined)delete process.env.SIE_API_KEY;else process.env.SIE_API_KEY=saved;});
  let live=true,searches=0,ranks=0;
  const denied=Error('Original authorization expired');
  await assert.rejects(withRepositoryFence({repository:repositoryId,dataKey:repositoryDataKey(repository),assert(){if(!live)throw denied;}},
    ()=>retrieveEvidence(repository,repository.merges[0],'helper',5,{
      gitRoot:fixture.root,ranker:'sie',
      semantic:{async search(){searches++;live=false;return {status:'unavailable',reason:'fixture'};},progress(){return undefined;}},
      rerank:{fetch:async()=>{ranks++;throw Error('Unexpected reranking');}},
    })),cause=>cause===denied);
  assert.equal(searches,1);assert.equal(ranks,0);
});

test('direct revision retrieval preserves original fence across semantic await',async t=>{
  const saved=process.env.SIE_API_KEY;process.env.SIE_API_KEY='fixture-local-only';
  t.after(()=>{if(saved===undefined)delete process.env.SIE_API_KEY;else process.env.SIE_API_KEY=saved;});
  const graph={findSnapshot:()=>({id:1}),readNodes:()=>[]} as unknown as GraphStore;
  let live=true,admitted=0,searches=0;
  const denied=Error('Original authorization expired');
  await assert.rejects(withRepositoryFence({repository:repositoryId,dataKey:repositoryDataKey(binding),assert(){if(!live)throw denied;}},
    ()=>retrieveRevisionEvidence({graph,repository:repositoryId,repositoryPath:'/unused-fixture',revision:landed,question:'fixture',limit:1,
      ranker:'sie',onAdmitted(){admitted++;},semantic:{async search(){searches++;live=false;return {status:'unavailable',reason:'fixture'};},progress(){return undefined;}}})),
    cause=>cause===denied);
  assert.equal(admitted,1);assert.equal(searches,1);
});

test('verified direct revision retrieval rejects malformed pins before admission',async()=>{
  let admitted=0;
  for(const revision of ['HEAD','a'.repeat(39),'A'.repeat(40)]){
    const result=await withRepositoryFence({repository:repositoryId,dataKey:repositoryDataKey(binding),assert(){}},
      ()=>retrieveRevisionEvidence({repository:repositoryId,revision,question:'fixture',limit:1,
        onAdmitted(){admitted++;}}));
    assert.deepEqual(result,{repository:repositoryId,revision,question:'fixture',limit:1,
      state:'unavailable',reason:'The revision must be a full lowercase commit ID'});
  }
  assert.equal(admitted,0);
});
