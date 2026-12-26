import { test } from 'node:test';
import { deepStrictEqual, equal, notEqual, ok } from 'node:assert/strict';
import { createApp } from '../src/server/app.ts';
import { createImportService, createRepositoryProofChecker, type ImportSummary } from '../src/server/jobs/index.ts';
import { createGithubClient, createPublicGithubClient } from '../src/server/repositories/index.ts';
import { openStore } from '../src/server/store/index.ts';
import { newVisitorId, visitorCookieName } from '../src/server/visitors/index.ts';
import { mockGithubFetch } from './support/mock-github.ts';

test('import finish cannot mint a visitor grant from a later remove/re-add epoch of the same artifact', {timeout:10_000}, async t=>{
  const owner='acme',name='widgets',url='https://github.com/acme/widgets';
  const visitor=newVisitorId(),headers={cookie:`${visitorCookieName}=${visitor}`};
  const now=()=>1_800_000_000_000;
  const store=openStore(':memory:',[],{verifiedRuntime:true});
  const anonymous=mockGithubFetch({'/repos/acme/widgets':{
    id:701,owner:{login:owner},name,default_branch:'main',private:false,visibility:'public',
  }});
  const legacy=mockGithubFetch({});
  const publicGithub=createPublicGithubClient({fetch:anonymous.fetch});
  const github=createGithubClient({token:'',fetch:legacy.fetch});
  let entered!:()=>void,release!:()=>void,proofCalls=0,kicks=0;
  const began=new Promise<void>(r=>{entered=r});
  const wait=new Promise<void>(r=>{release=r});
  const checker=createRepositoryProofChecker({
    store,now,monotonicNow:()=>0,ttlMs:60_000,timeoutMs:5000,
    github:{async repository(){
      proofCalls++;
      entered();
      await wait;
      return {owner,name,defaultBranch:'main',upstreamId:701};
    }},
  });
  const service=createImportService({store,github,publicGithub,visibility:checker,now,importer:{kick(){kicks++;}}});
  let finished:ImportSummary|undefined;
  const app=createApp({
    store,visitors:store,repositoryAccess:{store,checker},
    imports:{
      loadOlder:service.loadOlder,
      async submit(...args){finished=await service.submit(...args);return finished;},
    },
  });
  t.after(async()=>{release();await app.close();store.close();});

  // The deferred checker is the final proof after enrollment, not either
  // initial anonymous advisory lookup. The real receipt exists in SQLite.
  const pending=Promise.resolve(app.inject({url:'/api/repositories',method:'POST',headers,payload:{url}}));
  try {
    await Promise.race([began,pending.then(result=>{throw new Error('Import answered before finishing proof: '+result.statusCode);})]);
    const original=store.memberIdentity(visitor,owner,name);
    ok(original,'Original enrollment must already be committed');
    ok(store.remove(visitor,owner,name));
    const replacement=store.addBoundReceipt(visitor,original);
    ok(replacement);
    equal(replacement.repositoryId,original.repositoryId);
    equal(replacement.artifactKey,original.artifactKey);
    equal(replacement.upstreamId,original.upstreamId);
    notEqual(replacement.membershipEpoch,original.membershipEpoch);
  }finally{release();}
  const accepted=await pending;
  equal(accepted.statusCode,202);
  ok(finished);
  equal(finished.accessState,'needs-verification');
  equal(finished.verifiedAccess,undefined);
  equal(Object.hasOwn(finished,'verifiedAccess'),false);
  deepStrictEqual(accepted.json().repository,{
    id:'acme/widgets',owner,name,defaultBranch:'',branch:'',status:'queued',accessState:'needs-verification',
  });
  equal(proofCalls,1);
  equal(kicks,1);
  equal(legacy.calls.length,0);

  // A current *shared* proof exists, but GET may not borrow it for the replacement member.
  const passive=await app.inject({url:'/api/repositories',headers});
  equal(passive.statusCode,200);
  deepStrictEqual(passive.json().repositories,[]);
  equal(passive.json().savedAddresses[0].state,'needs-verification');
  const denied=await app.inject({url:'/api/repositories/acme/widgets/merges',headers});
  equal(denied.statusCode,503);
  equal(denied.headers['x-repository-access'],'verify');
  equal(proofCalls,1);

  const verified=await app.inject({url:'/api/repositories/acme/widgets/access',method:'POST',headers});
  equal(verified.statusCode,200);
  equal(proofCalls,1,'explicit Verify may reuse the current public repository proof');
  const visible=await app.inject({url:'/api/repositories',headers});
  equal(visible.statusCode,200);
  equal(visible.json().repositories.length,1);
  ok(typeof visible.json().repositories[0].accessScope==='string');
});
