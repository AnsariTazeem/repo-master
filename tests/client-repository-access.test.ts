import test from 'node:test';
import assert from 'node:assert/strict';
import {
  observeRepositoryAccess, repositoryAccessCurrent, captureRepositoryAccess,
  checkRepositoryResponse, assertRepositoryAccess, invalidateRepositoryAccess,
  reconcileRepositoryAccess, subscribeRepositoryAccessLoss, RepositoryAccessLost,
} from '../src/client/repository-access.ts';

test('expired and replaced browser scopes cannot be revived by late collection responses', () => {
  const id='example/late';
  const first={id,accessScope:'first',accessRemainingMs:120_000};
  const t=performance.now()-5;
  assert.equal(observeRepositoryAccess(first,t),true);
  const old=captureRepositoryAccess(id,first.accessScope);
  const current={id,accessScope:'second',accessRemainingMs:120_000};
  assert.equal(observeRepositoryAccess(current,performance.now()),true);
  assert.throws(()=>assertRepositoryAccess(old),RepositoryAccessLost);
  assert.equal(observeRepositoryAccess(first,t),false);
  // Missing entry from list request begun before explicit renewal cannot remove new grant.
  reconcileRepositoryAccess([],t);
  assert.equal(repositoryAccessCurrent(current),true);
  // A delayed denial of the old grant must not revoke new scope.
  assert.throws(()=>checkRepositoryResponse(old,new Response('unavailable',{status:503,headers:{'x-repository-access':'verify'}})),RepositoryAccessLost);
  assert.equal(repositoryAccessCurrent(current),true);
  invalidateRepositoryAccess(id,'verify','second');
  assert.equal(observeRepositoryAccess(current,performance.now()),false);
});
test('receipt deadline is conservative and old unscoped data is not admitted',()=>{
  const id='example/deadline';
  assert.equal(observeRepositoryAccess({id,accessScope:'too-late',accessRemainingMs:100},performance.now()-1000),false);
  assert.throws(()=>captureRepositoryAccess(id,'too-late'),RepositoryAccessLost);
  assert.equal(repositoryAccessCurrent({id}),false);
});
test('scoped successful response must carry exact cache-only header and lost scope is signaled',()=>{
  const repo={id:'example/header',accessScope:'scope-a',accessRemainingMs:60_000};
  const events:string[]=[];
  const dispose=subscribeRepositoryAccessLoss((id,scope,reason)=>{if(id===repo.id)events.push(`${scope}:${reason}`);});
  try{
    assert.equal(observeRepositoryAccess(repo,performance.now()),true);
    const held=captureRepositoryAccess(repo.id,repo.accessScope);
    checkRepositoryResponse(held,new Response('{}',{headers:{'x-repository-scope':repo.accessScope}}));
    assert.throws(()=>checkRepositoryResponse(held,new Response('{}',{headers:{'x-repository-scope':'other'}})),RepositoryAccessLost);
    assert.deepEqual(events,['scope-a:verify']);
    assert.equal(repositoryAccessCurrent(repo),false);
  }finally{dispose();}
});
test('passive missing verified repository invalidates only after a newer collection read',()=>{
  const repo={id:'example/passive',accessScope:'scope-p',accessRemainingMs:60_000};
  const t=performance.now();
  assert.equal(observeRepositoryAccess(repo,t),true);
  reconcileRepositoryAccess([],t-1);
  assert.equal(repositoryAccessCurrent(repo),true);
  reconcileRepositoryAccess([],performance.now());
  assert.equal(repositoryAccessCurrent(repo),false);
  assert.throws(()=>captureRepositoryAccess(repo.id,repo.accessScope),RepositoryAccessLost);
});
