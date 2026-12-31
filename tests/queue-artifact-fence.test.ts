import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test, type TestContext } from 'node:test';
import { enableRepositoryFences, repositoryDataKey, withRepositoryFence } from '../src/server/access/index.ts';
import { indexerVersion } from '../src/server/indexing/index.ts';
import { createQueueHooks } from '../src/server/jobs/index.ts';
import { openStore, type AccessMemberIdentity, type Store } from '../src/server/store/index.ts';

const owner='acme', name='app', visitor='original';
const slug=owner+'/'+name;
const before='a'.repeat(40),landed='b'.repeat(40);
type Binding=AccessMemberIdentity;

function fixture(t:TestContext){
  const dir=mkdtempSync(join(tmpdir(),'repo-master-queue-fence-')),path=join(dir,'state.sqlite');
  const store=openStore(path,[],{verifiedRuntime:true}),writer=openStore(path,[],{verifiedRuntime:true}),raw=new DatabaseSync(path);
  raw.exec('PRAGMA foreign_keys=ON');
  t.after(()=>{raw.close();writer.close();store.close();rmSync(dir,{recursive:true,force:true});});
  let upstream=701;
  const seed=(repoName=name,who=visitor,via=store)=>{
    const imported=via.enqueueImport({owner,name:repoName,defaultBranch:'main',upstreamId:upstream++},1);
    for(const number of [1,2,3])via.saveMerge(imported.repositoryId,{number,url:'fixture',before,landed,status:'ready'});
    const bind=via.addBoundReceipt(who,via.accessIdentity(owner,repoName)!);
    assert.ok(bind);
    const insert=raw.prepare("INSERT INTO import_jobs(repository_id,branch,merge_limit,status,max_attempts,run_after,kind,merge_number,index_version,artifact_data_epoch,priority) VALUES(?,'',0,?,3,0,'index',?,?,1,0)");
    insert.run(imported.repositoryId,'queued',1,null);
    insert.run(imported.repositoryId,'done',2,'old-indexer');
    insert.run(imported.repositoryId,'done',3,indexerVersion);
    return bind;
  };
  const rows=()=>raw.prepare("SELECT id,repository_id,kind,merge_number,status,priority,index_version,artifact_data_epoch,run_after FROM import_jobs WHERE kind IN ('index','embed') ORDER BY id").all();
  const exact=(member:Binding,who=visitor,live=()=>true)=>{
    const denied=Error('Original membership lost');
    return {repository:member.owner+'/'+member.name,dataKey:repositoryDataKey(member),assert(){
      const current=store.memberIdentity(who,member.owner,member.name);
      if(!live()||!current||current.artifactKey!==member.artifactKey||current.repositoryId!==member.repositoryId
        ||current.upstreamId!==member.upstreamId||current.membershipEpoch!==member.membershipEpoch)throw denied;
    }};
  };
  return {store,writer,raw,seed,rows,exact};
}
const actions={
  prioritize:(s:Store)=>s.bumpIndex(owner,name,1),
  stale:(s:Store)=>s.reindexStale(owner,name,2,10),
  embed:(s:Store)=>s.requestEmbedding(owner,name,10),
};
type Action=keyof typeof actions;

test('verified queue actions keep exact current member behavior and cannot touch another address',t=>{
  const f=fixture(t),member=f.seed(),other=f.seed('other','foreign');
  const oldForeign=f.rows().filter(row=>row.repository_id===other.repositoryId);
  const scope=f.exact(member);
  withRepositoryFence(scope,()=>{
    assert.equal(actions.prioritize(f.store),true);
    assert.equal(actions.prioritize(f.store),false);
    assert.equal(actions.stale(f.store),true);
    assert.equal(actions.embed(f.store),1);
    assert.equal(actions.embed(f.store),0);
    assert.throws(()=>f.store.bumpIndex(owner,'other',1),{code:'conflict'});
    assert.throws(()=>f.store.reindexStale(owner,'other',2,10),{code:'conflict'});
    assert.throws(()=>f.store.requestEmbedding(owner,'other',10),{code:'conflict'});
  });
  const own=f.rows().filter(row=>row.repository_id===member.repositoryId);
  assert.ok(own.some(row=>row.kind==='index'&&row.merge_number===1&&Number(row.priority)>0));
  assert.ok(own.some(row=>row.kind==='index'&&row.merge_number===2&&row.status==='queued'));
  assert.deepEqual(own.filter(row=>row.kind==='embed').map(row=>row.merge_number),[3]);
  assert.deepEqual(f.rows().filter(row=>row.repository_id===other.repositoryId),oldForeign);
});

test('same-address replacement cannot receive queue work even under an old artifact scope whose callback does not revoke',t=>{
  const f=fixture(t),original=f.seed();
  assert.ok(f.writer.retireIdentity(original.repositoryId,original.artifactKey));
  const replacement=f.seed(name,'replacement',f.writer);
  assert.notEqual(replacement.artifactKey,original.artifactKey);
  const snapshot=f.rows();
  // Keep the old assertion deliberately live to independently exercise the
  // SQL artifact filter, not just the genuine member grant callback.
  withRepositoryFence({repository:slug,dataKey:repositoryDataKey(original),assert(){}},()=>{
    assert.equal(actions.prioritize(f.store),false);
    assert.equal(actions.stale(f.store),false);
    assert.equal(actions.embed(f.store),0);
  });
  assert.deepEqual(f.rows(),snapshot);
  withRepositoryFence(f.exact(replacement,'replacement'),()=>{
    assert.equal(actions.prioritize(f.store),true);
    assert.equal(actions.stale(f.store),true);
    assert.equal(actions.embed(f.store),1);
  });
  assert.notDeepEqual(f.rows(),snapshot);
});

for(const action of Object.keys(actions) as Action[])test(action+' rechecks membership after acquiring the SQL write lock',t=>{
  const f=fixture(t),member=f.seed(),snapshot=f.rows();
  const originalExec=DatabaseSync.prototype.exec;let armed=true;
  t.mock.method(DatabaseSync.prototype,'exec',function(this:DatabaseSync,sql:string){
    if(armed&&sql==='BEGIN IMMEDIATE'){
      armed=false;
      // Actual independent writer removes/re-adds the same artifact/member,
      // but changes membership epoch before this operation acquires its lock.
      assert.ok(f.writer.remove(visitor,owner,name));
      const rebound=f.writer.addBoundReceipt(visitor,f.writer.accessIdentity(owner,name)!);
      assert.ok(rebound);assert.equal(rebound.artifactKey,member.artifactKey);
      assert.notEqual(rebound.membershipEpoch,member.membershipEpoch);
    }
    return Reflect.apply(originalExec,this,[sql]);
  });
  assert.throws(()=>withRepositoryFence(f.exact(member),()=>actions[action](f.store)),/Original membership lost/);
  assert.equal(armed,false,'Must reach the intended lock boundary');
  assert.deepEqual(f.rows(),snapshot);
});

for(const action of Object.keys(actions) as Action[])test(action+' rolls back a real write if the original access fence expires before commit',t=>{
  const f=fixture(t),member=f.seed(),snapshot=f.rows();
  const prepare=DatabaseSync.prototype.prepare;
  let armed=true,live=true,writes=0;
  const isWrite=(sql:string)=>action==='prioritize'?sql.startsWith('UPDATE import_jobs SET priority = ?'):
    action==='stale'?sql.startsWith("UPDATE import_jobs SET status='queued',run_after=?,attempts=0"):
    sql.includes("INSERT INTO import_jobs (repository_id, branch, merge_limit, status, max_attempts, run_after, kind, merge_number)")&&sql.includes("'embed'");
  t.mock.method(DatabaseSync.prototype,'prepare',function(this:DatabaseSync,sql:string){
    const stmt=prepare.call(this,sql);
    if(armed&&isWrite(sql)){
      const run=stmt.run;
      Object.defineProperty(stmt,'run',{value:(...args:unknown[])=>{
        const result=Reflect.apply(run,stmt,args);
        if(armed){armed=false;writes++;live=false;}
        return result;
      }});
    }
    return stmt;
  });
  assert.throws(()=>withRepositoryFence(f.exact(member,visitor,()=>live),()=>actions[action](f.store)),/Original membership lost/);
  assert.equal(writes,1,'Must execute the intended SQL write before revocation');
  assert.deepEqual(f.rows(),snapshot,'The transaction must roll back the stale write');
});

test('stale retained epoch replacement rolls back its new index job on lost grant',t=>{
  const f=fixture(t),member=f.seed();
  f.raw.prepare("UPDATE import_jobs SET artifact_data_epoch=0 WHERE repository_id=? AND kind='index' AND merge_number=2").run(member.repositoryId);
  const snapshot=f.rows(),prepare=DatabaseSync.prototype.prepare;
  let live=true,writes=0;
  t.mock.method(DatabaseSync.prototype,'prepare',function(this:DatabaseSync,sql:string){
    const stmt=prepare.call(this,sql);
    if(sql.includes('INSERT INTO import_jobs (repository_id, branch, merge_limit, status, max_attempts, run_after, kind, merge_number, visitor_id, priority)')&&sql.includes("'index'")){
      const run=stmt.run;
      Object.defineProperty(stmt,'run',{value:(...args:unknown[])=>{
        const result=Reflect.apply(run,stmt,args);writes++;live=false;return result;
      }});
    }
    return stmt;
  });
  assert.throws(()=>withRepositoryFence(f.exact(member,visitor,()=>live),()=>actions.stale(f.store)),/Original membership lost/);
  assert.equal(writes,1);assert.deepEqual(f.rows(),snapshot);
});

test('opening an already prioritized merge keeps the read-only fast path',t=>{
  const f=fixture(t),member=f.seed(),scope=f.exact(member);
  assert.equal(withRepositoryFence(scope,()=>actions.prioritize(f.store)),true);
  const originalExec=DatabaseSync.prototype.exec;
  let writeLocks=0;
  t.mock.method(DatabaseSync.prototype,'exec',function(this:DatabaseSync,sql:string){
    if(sql==='BEGIN IMMEDIATE')writeLocks++;
    return Reflect.apply(originalExec,this,[sql]);
  });
  assert.equal(withRepositoryFence(scope,()=>actions.prioritize(f.store)),false);
  assert.equal(writeLocks,0);
});

// The old assertion deliberately stays live to exercise exact artifact
// selection at the lock boundary independently of membership revocation.
for(const action of Object.keys(actions) as Action[])test(action+' cannot retarget a replacement artifact at the SQL write lock',t=>{
  const f=fixture(t),original=f.seed(),originalExec=DatabaseSync.prototype.exec;
  const race:{replacement?:Binding;rows?:ReturnType<typeof f.rows>}={};
  let armed=true;
  t.mock.method(DatabaseSync.prototype,'exec',function(this:DatabaseSync,sql:string){
    if(armed&&sql==='BEGIN IMMEDIATE'){
      armed=false;
      // Independent writer wins before the original action acquires its lock.
      assert.ok(f.writer.retireIdentity(original.repositoryId,original.artifactKey));
      race.replacement=f.seed(name,'replacement',f.writer);
      assert.notEqual(race.replacement.artifactKey,original.artifactKey);
      assert.notEqual(race.replacement.repositoryId,original.repositoryId);
      race.rows=f.rows();
    }
    return Reflect.apply(originalExec,this,[sql]);
  });
  const oldScope={repository:slug,dataKey:repositoryDataKey(original),assert(){}};
  assert.equal(withRepositoryFence(oldScope,()=>actions[action](f.store)),action==='embed'?0:false);
  assert.equal(armed,false,'Must reach the original action write lock');
  assert.ok(race.replacement&&race.rows);
  assert.deepEqual(f.rows(),race.rows,'An old scope must not change the replacement queue');
  assert.equal(withRepositoryFence(f.exact(race.replacement,'replacement'),()=>actions[action](f.store)),action==='embed'?1:true);
  assert.notDeepEqual(f.rows(),race.rows,'The exact new artifact can still queue its own work');
});

// Keep the irreversible process-local strict setting at the end of this
// isolated test module; no product or other test configuration is changed.
test('queue hooks require the original current grant and never pump after denial or revocation',t=>{
  const logged:unknown[][]=[];
  t.mock.method(console,'error',(...args:unknown[])=>{logged.push(args);});
  enableRepositoryFences();
  type Mode='current'|'prioritize'|'stale'|'stale-bump'|'embed';
  const make=(mode:Mode)=>{
    const calls:string[]=[];
    let live=true,pumps=0;
    const verify=(actualOwner:string,actualName:string,number?:number)=>{
      assert.equal(actualOwner,owner);assert.equal(actualName,name);
      if(number!==undefined)assert.equal(number,1);
    };
    const store={
      bumpIndex(o:string,n:string,no:number){
        verify(o,n,no);calls.push('bump');
        if(mode==='prioritize'||mode==='stale-bump')live=false;
        return true;
      },
      reindexStale(o:string,n:string,no:number,now:number){
        verify(o,n,no);assert.equal(now,10);calls.push('stale');
        if(mode==='stale')live=false;
        return true;
      },
      requestEmbedding(o:string,n:string,now:number){
        verify(o,n);assert.equal(now,10);calls.push('embed');
        if(mode==='embed')live=false;
        return 1;
      },
    } as unknown as Store;
    const hooks=createQueueHooks({store,dailyEmbedTokens:0,now:()=>10,onPrioritized:()=>{pumps++;}});
    const scope={repository:slug,dataKey:'artifact:12345678-1234-4234-8234-123456789abc',assert(){
      if(!live)throw Error('Original hook grant lost');
    }};
    return {hooks,scope,calls,pumps:()=>pumps};
  };
  const denied=make('current');
  denied.hooks.prioritize(owner,name,1);
  assert.equal(denied.hooks.reindexStale(owner,name,1),true,'Existing unavailable refresh result');
  denied.hooks.requestEmbedding(owner,name);
  assert.deepEqual(denied.calls,[]);assert.equal(denied.pumps(),0);
  assert.equal(logged.length,3);
  assert.ok(logged.every(row=>row[1] instanceof Error&&row[1].message.includes('verified access')));

  for(const mode of ['prioritize','stale','stale-bump','embed'] as const){
    const result=make(mode);
    const previous:number=logged.length;
    withRepositoryFence(result.scope,()=>{
      if(mode==='prioritize')result.hooks.prioritize(owner,name,1);
      else if(mode==='embed')result.hooks.requestEmbedding(owner,name);
      else assert.equal(result.hooks.reindexStale(owner,name,1),true);
    });
    assert.deepEqual(result.calls,mode==='prioritize'?['bump']:mode==='embed'?['embed']:mode==='stale'?['stale']:['stale','bump']);
    assert.equal(result.pumps(),0);
    assert.equal(logged.length,previous+1);
    assert.ok(logged.at(-1)?.[1] instanceof Error);
    assert.equal((logged.at(-1)![1] as Error).message,'Original hook grant lost');
  }
  const current=make('current'),previous=logged.length;
  withRepositoryFence(current.scope,()=>{
    current.hooks.prioritize(owner,name,1);
    assert.equal(current.hooks.reindexStale(owner,name,1),true);
    current.hooks.requestEmbedding(owner,name);
  });
  assert.deepEqual(current.calls,['bump','stale','bump','embed']);
  assert.equal(current.pumps(),2);assert.equal(logged.length,previous);
});
