import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { createApp } from '../src/server/app.ts';
import { createImportService, type ImportService, type ImportVerifiedAccess } from '../src/server/jobs/import-service.ts';
import { createRepositoryProofChecker } from '../src/server/jobs/repository-visibility.ts';
import { createGithubClient, createPublicGithubClient } from '../src/server/repositories/index.ts';
import { newVisitorId, visitorCookieName } from '../src/server/visitors/index.ts';
import { mockGithubFetch } from './support/mock-github.ts';
import type { RepositoryRecord } from '../src/server/repositories/catalog.ts';
import { importAdmissionHeaderSql, importAdmissionQueuedSql, importAdmissionTargetSql,
  type ImportAdmissionHeader, type ImportAdmissionReader } from '../src/server/store/import-admission.ts';
import { openStore, type Store } from '../src/server/store/store.ts';

const oldHeader = (record: RepositoryRecord): ImportAdmissionHeader => {
  const { merges, headRevision, mergeProgress, ...header } = record;
  if (record.artifactKey !== undefined) Object.defineProperty(header, 'artifactKey', {value:record.artifactKey, enumerable:false});
  return header;
};

/** Test control only: the previous import service hydrated the full catalogue
 * at each lookup. No fallback to this path exists in the product. */
function fullCatalogueControl(store: Store): ImportAdmissionReader {
  const old = (owner: string, name: string) => store.repositories().find(r => r.owner === owner && r.name === name);
  return {
    importAdmissionHeader(owner, name) {
      const row = old(owner, name);
      return row && oldHeader(row);
    },
    importAdmissionState(owner, name, pullNumber) {
      const row = old(owner, name);
      if (!row) return undefined;
      const repository = oldHeader(row);
      if (pullNumber === undefined) return {repository, queuedMerge:row.merges.some(m => m.status === 'queued')};
      const selected = row.merges.find(m => m.number === pullNumber);
      return {repository, ...(selected ? {selectedMerge:{status:selected.status!}} : {})};
    },
    importRepositoryCount() { return store.repositories().length; },
  };
}

test('import admission metadata exactly matches the full catalogue across statuses, literal addresses and cursors', t => {
  const dir = mkdtempSync(join(tmpdir(), 'repo-master-import-admission-'));
  const path = join(dir, 'catalog.sqlite');
  const store = openStore(path, [], {verifiedRuntime:true});
  const raw = new DatabaseSync(path);
  raw.exec('PRAGMA foreign_keys=ON');
  t.after(() => { raw.close(); store.close(); rmSync(dir, {recursive:true,force:true}); });
  const repo = raw.prepare(`INSERT INTO repositories
    (id,owner,name,default_branch,branch,status,failure_reason,head_revision,artifact_key,upstream_id,identity_blocked)
    VALUES(?,?,?,?,?,?,?,?,?,?,?)`);
  const seed = (id:number, name:string, branch:string|null, status:string, bound:boolean, blocked=0, reason:string|null=null) =>
    repo.run(id,'Fixture',name,'main',branch,status,reason,'a'.repeat(40),bound?'artifact-'+id:null,bound?100+id:null,blocked);
  seed(1,'Ready','release','ready',true);
  seed(2,'Failed','main','failed',true,0,'retryable fixture');
  seed(3,'Legacy',null,'active',false);
  seed(4,'EmptyBranch','','queued',false,0,'waiting fixture');
  seed(5,'Blocked','main','ready',true,1);
  seed(6,'case',null,'ready',false);
  seed(7,'Case','other','browsable',false);
  seed(8,'NoHistory','main','importing',true);
  seed(9,'Partial','release','partial',true);
  const cursor = raw.prepare('INSERT INTO import_cursors(repository_id,branch,exhausted) VALUES(?,?,?)');
  cursor.run(1,'release',0); cursor.run(1,'main',1);
  cursor.run(2,'main',1); cursor.run(3,'main',0);
  cursor.run(4,'',0); cursor.run(4,'main',1);
  cursor.run(7,'main',0); // Not the tracked branch.
  cursor.run(9,'release',1);
  const save = raw.prepare(`INSERT INTO merges(repository_id,number,url,before,landed,status,title,author)
    VALUES(?,?,?,?,?,?,?,?)`);
  const statuses = ['ready','partial','failed','queued','importing'] as const;
  statuses.forEach((status,index) => save.run(1,index+1,'https://example.test/pull/'+(index+1),
    'a'.repeat(40),'b'.repeat(40),status,'metadata not needed for admission','fixture-author'));
  save.run(5,1,'https://example.test/pull/1','a'.repeat(40),'b'.repeat(40),'ready','blocked history','fixture-author');
  save.run(7,1,'https://example.test/pull/1','a'.repeat(40),'b'.repeat(40),'queued','unrelated history','fixture-author');
  raw.prepare(`INSERT INTO import_jobs(repository_id,branch,merge_limit,status,max_attempts,run_after,kind,merge_number)
    VALUES(1,'',0,'queued',1,0,'index',1)`).run();

  const control = fullCatalogueControl(store);
  const before = raw.prepare('PRAGMA data_version').get()!.data_version;
  assert.equal(store.importRepositoryCount(), control.importRepositoryCount());
  assert.equal(store.importRepositoryCount(), 8);
  for (const [owner,name] of [
    ...['Ready','Failed','Legacy','EmptyBranch','Blocked','case','Case','NoHistory','Partial','Missing','ready'].map(name => ['Fixture',name]),
    ['fixture','Ready'],
  ]) {
    const got = store.importAdmissionHeader(owner,name), want = control.importAdmissionHeader(owner,name);
    assert.deepEqual(got,want);
    assert.equal(got?.artifactKey,want?.artifactKey);
    if(got) {
      assert.ok(!('merges' in got) && !('mergeProgress' in got) && !('headRevision' in got));
      assert.ok(!Object.keys(got).includes('artifactKey'));
      assert.doesNotMatch(JSON.stringify(got),/fixture-author|not needed for admission|upstream_id/);
    }
    const ordinary = store.importAdmissionState(owner,name);
    assert.deepEqual(ordinary,control.importAdmissionState(owner,name));
    assert.equal(ordinary?.repository.artifactKey,want?.artifactKey);
    for (const number of [1,2,3,4,5,6,Number.MAX_SAFE_INTEGER]) {
      const targeted = store.importAdmissionState(owner,name,number);
      assert.deepEqual(targeted,control.importAdmissionState(owner,name,number));
      assert.equal(targeted?.repository.artifactKey,want?.artifactKey);
      if(targeted) assert.ok(!Object.hasOwn(targeted,'queuedMerge'));
    }
  }
  assert.equal(store.importAdmissionHeader('Fixture','Ready')?.olderAvailable,true);
  assert.equal(store.importAdmissionHeader('Fixture','Legacy')?.olderAvailable,true);
  assert.equal(store.importAdmissionHeader('Fixture','EmptyBranch')?.olderAvailable,true);
  assert.equal(store.importAdmissionHeader('Fixture','Case')?.olderAvailable,undefined);
  assert.equal(store.importAdmissionState('Fixture','Ready')?.queuedMerge,true);
  assert.equal(store.importAdmissionState('Fixture','Failed')?.queuedMerge,false);
  assert.equal(store.importAdmissionHeader('Fixture','Blocked'),undefined);
  assert.equal(raw.prepare('PRAGMA data_version').get()!.data_version,before);

  for (const [sql,args] of [
    [importAdmissionHeaderSql,['Fixture','Ready']],
    [importAdmissionQueuedSql,['Fixture','Ready']],
    [importAdmissionTargetSql,[1,'Fixture','Ready']],
  ] as const) {
    const plan = raw.prepare('EXPLAIN QUERY PLAN '+sql).all(...args).map(row => String(row.detail));
    t.diagnostic(plan.join('\n'));
    assert.ok(plan.some(line => /SEARCH r USING.*INDEX.*owner=\?.*name=\?/.test(line)), JSON.stringify(plan));
    assert.ok(plan.some(line => /SEARCH c USING.*INDEX.*repository_id=\?.*branch=\?/.test(line)), JSON.stringify(plan));
    assert.ok(plan.every(line => !/^SCAN (r|c|m)\b/.test(line)),JSON.stringify(plan));
    if(sql !== importAdmissionHeaderSql) assert.ok(plan.some(line => /SEARCH m USING.*INDEX.*repository_id=\?/.test(line)),JSON.stringify(plan));
    if(sql === importAdmissionTargetSql) assert.ok(plan.some(line => /SEARCH m USING.*INDEX.*number=\?/.test(line)),JSON.stringify(plan));
  }
});

type Work = { statements:number; returnedRows:number; writes:number; historyReads:number; indexReads:number };
const empty = (): Work => ({statements:0,returnedRows:0,writes:0,historyReads:0,indexReads:0});

/** The normal strict HTTP import path, same current member and grant, with
 * the prior full-catalogue lookup as a test-only A/B control. SQL returned
 * rows are observed; they are not SQLite internal B-tree visits or a load claim. */
test('warm ordinary and selected PR imports do not hydrate unrelated histories', {timeout:90_000}, async t => {
  const dir = mkdtempSync(join(tmpdir(),'repo-master-import-admission-work-'));
  const path = join(dir,'catalog.sqlite');
  let work: Work | undefined;
  const prepare = DatabaseSync.prototype.prepare;
  t.mock.method(DatabaseSync.prototype,'prepare',function(this:DatabaseSync,sql:string) {
    const statement=prepare.call(this,sql);
    for(const method of ['all','get','run'] as const) {
      const original=statement[method];
      Object.defineProperty(statement,method,{value:(...args:unknown[])=>{
        const result=Reflect.apply(original,statement,args);
        if(work) {
          work.statements++;
          if(method==='run') work.writes++;
          else work.returnedRows+=Array.isArray(result)?result.length:result==null?0:1;
          if (/SELECT number, url, before, landed/.test(sql)) work.historyReads++;
          if (/SELECT merge_number, status, outcome, failure_reason/.test(sql)) work.indexReads++;
        }
        return result;
      }});
    }
    return statement;
  });
  t.mock.method(globalThis,'fetch',async()=>{throw new Error('External fetch is forbidden in the import fixture.');});
  const wall=Date.now();
  t.mock.method(Date,'now',()=>wall);
  const store=openStore(path,[],{verifiedRuntime:true});
  const seed=new DatabaseSync(path);
  seed.exec('PRAGMA foreign_keys=ON');
  const owner='fixture',name='selected',visitor=newVisitorId(),address=owner+'/'+name;
  const remote=mockGithubFetch({
    ['/repos/'+address]:{id:1001,owner:{login:owner},name,full_name:address,default_branch:'main',private:false,visibility:'public'},
    ['/repos/'+address+'/branches/release']:{name:'release',commit:{sha:'a'.repeat(40)}},
  });
  const legacyTransport=mockGithubFetch({});
  const github=createGithubClient({token:'',fetch:legacyTransport.fetch});
  const publicGithub=createPublicGithubClient({fetch:remote.fetch});
  const checker=createRepositoryProofChecker({store,github:publicGithub,now:()=>wall,monotonicNow:()=>0,ttlMs:300_000,timeoutMs:5000});
  const insertRepo=seed.prepare(`INSERT INTO repositories(id,owner,name,default_branch,branch,status,head_revision,upstream_id,artifact_key)
    VALUES(?,?,?,?,?,'ready',?,?,?)`);
  const insertMerge=seed.prepare(`INSERT INTO merges(repository_id,number,url,before,landed,status,title,author)
    VALUES(?,?,?,?,?,?,?,?)`);
  const insertJob=seed.prepare(`INSERT INTO import_jobs(repository_id,branch,merge_limit,status,max_attempts,run_after,kind,merge_number)
    VALUES(?,'',0,'done',1,0,'index',?)`);
  const perRepo=250,totalRepos=50;
  function addFixture(first:number,last:number) {
    seed.exec('BEGIN IMMEDIATE');
    try {
      for(let id=first;id<=last;id++) {
        const key=id===1?name:'unrelated-'+id;
        insertRepo.run(id,owner,key,'main',id===1?'release':'main','a'.repeat(40),1000+id,'artifact-'+id);
        for(let number=1;number<=perRepo;number++) {
          const status=number%2===0?'partial':'ready';
          insertMerge.run(id,number,'https://github.com/'+owner+'/'+key+'/pull/'+number,'b'.repeat(40),'a'.repeat(40),status,'Fixture '+key+' '+number,'fixture-author');
          if(number%10===0) insertJob.run(id,number);
        }
      }
      seed.exec('COMMIT');
    } catch(error) {seed.exec('ROLLBACK');throw error;}
  }
  addFixture(1,1);
  const binding=store.accessIdentity(owner,name)!;
  const member=store.addBoundReceipt(visitor,binding)!;
  assert.ok(member);
  const {blocked,...proofBinding}=binding;
  const grant=await checker.acquire(proofBinding);
  assert.equal(grant.state,'verified');
  const oldStore:Store={...store,...fullCatalogueControl(store)};
  let kicks=0,baseline=false,lastEvidence:ImportVerifiedAccess|undefined;
  const evidence=():ImportVerifiedAccess|undefined=>lastEvidence;
  const options={github,publicGithub,visibility:checker,now:()=>wall,limits:{maxRepositories:1},importer:{kick(){kicks++;}}};
  const narrow=createImportService({...options,store}),wide=createImportService({...options,store:oldStore});
  const imports:ImportService={
    loadOlder(owner,name){return (baseline?wide:narrow).loadOlder(owner,name);},
    async submit(...args) {
      const result=await (baseline?wide:narrow).submit(...args);
      lastEvidence=result.verifiedAccess;
      return result;
    },
  };
  const app=createApp({store,visitors:store,repositoryAccess:{store,checker},imports});
  t.after(async()=>{await app.close();seed.close();store.close();rmSync(dir,{recursive:true,force:true});});
  const proofsBefore=remote.calls.length;
  assert.equal(proofsBefore,1);
  const expected={id:address,owner,name,defaultBranch:'main',branch:'release',status:'ready'};
  let firstScope:string|undefined;
  const verify=async(pullNumber?:number,branch?:string)=>{
    lastEvidence=undefined;
    const response=await app.inject({method:'POST',url:'/api/repositories',
      headers:{cookie:visitorCookieName+'='+visitor},
      payload:{url:'https://github.com/'+address,...(pullNumber===undefined?{}:{pullNumber}),...(branch===undefined?{}:{branch})}});
    assert.equal(response.statusCode,202,response.body);
    assert.doesNotMatch(response.body,/artifactKey|upstreamId|membershipEpoch|repositoryId|fixture-author|unrelated-/);
    const {accessRemainingMs,accessScope,...summary}=response.json().repository;
    assert.deepEqual(summary,expected);
    assert.ok(accessRemainingMs>0&&accessRemainingMs<=300_000);
    assert.ok(typeof accessScope==='string'&&accessScope.length>20);
    if(firstScope===undefined)firstScope=accessScope;else assert.equal(accessScope,firstScope);
    const accepted=evidence();
    assert.equal(accepted?.grant,grant);
    assert.equal(accepted?.membershipEpoch,member.membershipEpoch);
    assert.deepEqual(accepted?.binding,proofBinding);
  };
  // Establish one visitor lease before any timed comparison. The current
  // schema's ordinary omitted branch reopening behavior must be preserved,
  // not silently replaced with a new branch-selection policy in a read patch.
  await verify();
  const durable=()=>({
    target:seed.prepare('SELECT * FROM repositories WHERE id=1').get(),
    merges:seed.prepare('SELECT * FROM merges WHERE repository_id=1 ORDER BY number').all(),
    jobs:seed.prepare('SELECT * FROM import_jobs WHERE repository_id=1 ORDER BY id').all(),
    member:store.memberIdentity(visitor,owner,name),saved:store.savedAddresses(visitor),
    visitor:seed.prepare('SELECT * FROM visitors WHERE id=?').get(visitor),
    entries:seed.prepare('SELECT * FROM collection_entries WHERE visitor_id=? ORDER BY repository_id').all(visitor),
  });
  const before=durable();
  const kicksBefore=kicks;
  async function measure(size:number,pullNumber?:number) {
    const reports=[{label:'projection',samples:[] as Work[],durations:[] as number[]},
      {label:'full-catalogue-control',samples:[] as Work[],durations:[] as number[]}];
    for(const variant of [0,1,1,0,1,0,0,1]) {
      baseline=variant===1;
      const began=performance.now();
      work=empty();
      try { await verify(pullNumber); }
      finally {
        reports[variant].durations.push(performance.now()-began);
        reports[variant].samples.push(work!);
        work=undefined;
      }
    }
    for(const row of reports){
      const duration=[...row.durations].sort((a,b)=>a-b);
      t.diagnostic(JSON.stringify({label:row.label,repositories:size,pullNumber:pullNumber??null,
        samples:row.samples.length,p50ms:Number(duration[Math.ceil(duration.length*.5)-1].toFixed(3)),
        p95ms:Number(duration[Math.ceil(duration.length*.95)-1].toFixed(3)),observed:row.samples}));
      for(const sample of row.samples) assert.deepEqual(sample,row.samples[0]);
    }
    const [projection,full]=reports.map(row=>row.samples[0]);
    assert.equal(projection.historyReads,0);
    assert.equal(projection.indexReads,0);
    assert.equal(full.historyReads,size*4,'count, known header, admission and finish each hydrated the previous catalogue');
    assert.equal(full.indexReads,size*4);
    assert.ok(full.returnedRows>=size*perRepo*4);
    assert.ok(projection.returnedRows<full.returnedRows);
    assert.ok(projection.statements<full.statements);
    assert.equal(projection.writes,full.writes);
    return projection;
  }
  const smallOrdinary=await measure(1),smallTarget=await measure(1,2);
  addFixture(2,totalRepos);
  assert.deepEqual(await measure(totalRepos),smallOrdinary);
  assert.deepEqual(await measure(totalRepos,2),smallTarget);
  assert.equal(kicks-kicksBefore,32);
  assert.equal(remote.calls.length,proofsBefore,'warm ordinary and stored PR imports use the original proof and no new upstream calls');
  assert.equal(legacyTransport.calls.length,0);
  assert.deepEqual(durable(),before,'no job, merge, branch, identity or membership changes from idempotent warm opens');
  // Explicit branch verification still makes its existing physical request.
  baseline=false;await verify(undefined,'release');
  baseline=true;await verify(undefined,'release');
  assert.equal(remote.calls.length,proofsBefore+2);
  assert.deepEqual(durable(),before);
});
