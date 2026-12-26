import { test } from 'node:test';
import { equal, deepStrictEqual, notEqual, ok, throws } from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { DatabaseSync } from 'node:sqlite';
import { migrations, openStore } from '../src/server/store/store.ts';

const legacy={owner:'sample',name:'legacy',defaultBranch:'main'};
const artifact='00000000-0000-4000-a000-000000000001';
function database(t:{after(fn:()=>void):void}) {
  const root=mkdtempSync(join(tmpdir(),'repository-lifecycle-'));
  t.after(()=>rmSync(root,{recursive:true,force:true}));
  return join(root,'test.db');
}
const plain=(rows:Record<string,unknown>[])=>rows.map(row=>({...row}));

test('v23 upgrade retains old histories, queue rows, membership and parse bytes; binds only exact qualified identity', t=>{
  const path=database(t),db=new DatabaseSync(path);
  db.exec('PRAGMA foreign_keys=ON');
  for(const migration of migrations.slice(0,23))db.exec(migration);
  db.exec("PRAGMA user_version=23");
  db.exec("INSERT INTO repositories(id,owner,name,default_branch,status) VALUES(1,'sample','legacy','main','active')");
  db.prepare("INSERT INTO repositories(id,owner,name,default_branch,status,upstream_id,artifact_key) VALUES(2,'sample','bound','main','active',27,?)").run(artifact);
  db.exec("INSERT INTO visitors(id,created_at) VALUES('a',1),('b',2)");
  db.exec("INSERT INTO collection_entries(visitor_id,repository_id,added_at) VALUES('a',1,1),('b',1,2),('a',2,3)");
  db.exec("INSERT INTO merges(repository_id,number,url,before,landed,basis) VALUES(1,12,'https://example.test/pr/12','before','after','merge-commit')");
  db.exec("INSERT INTO import_jobs(repository_id,branch,merge_limit,status,max_attempts,run_after) VALUES(1,'main',3,'queued',3,0)");
  // Older cache schemas differ in the payload column spelling; use positional insert.
  for(const key of ['sample/legacy','sample/bound','Sample/Bound','orphan/missing']) {
    db.prepare("INSERT INTO graph_blob_parses VALUES(?,?,?,?,?)").run(key,'blob','x.ts','v',Buffer.from(key));
  }
  db.prepare("INSERT INTO overview_summaries(cache_key,repository,model,body,created_at) VALUES('old-key','sample/legacy','model','{}',1)").run();
  db.close();
  const s=openStore(path);t.after(()=>s.close());
  equal(s.accessIdentity('sample','legacy'),undefined);
  equal(s.memberIdentity('a','sample','legacy'),undefined);
  ok(s.unmeasuredRepositories().some(row=>row.id===1&&row.owner==='sample'&&row.name==='legacy'));
  equal(s.memberIdentity('a','sample','bound')?.artifactKey,artifact);
  deepStrictEqual(s.savedAddresses('b'),[{owner:'sample',name:'legacy',branch:'main',state:'reopen-required'}]);
  const inspect=new DatabaseSync(path);t.after(()=>inspect.close());
  equal(inspect.prepare('SELECT COUNT(*) count FROM collection_entries').get()!.count,3);
  equal(inspect.prepare('SELECT COUNT(*) count FROM merges').get()!.count,1);
  equal(inspect.prepare('SELECT status FROM import_jobs').get()!.status,'failed');
  equal(inspect.prepare('SELECT COUNT(*) count FROM graph_blob_parses').get()!.count,4);
  equal(inspect.prepare('SELECT COUNT(*) count FROM overview_summaries').get()!.count,1);
  for(const key of ['sample/legacy','Sample/Bound','orphan/missing']){
    const retained='retained:'+Buffer.from(key).toString('hex');
    equal(inspect.prepare('SELECT COUNT(*) count FROM graph_blob_parses WHERE repository=?').get(retained)!.count,1);
  }
  equal(inspect.prepare('SELECT COUNT(*) count FROM graph_blob_parses WHERE repository=?').get('artifact:'+artifact)!.count,1);
  deepStrictEqual(plain(inspect.prepare('PRAGMA foreign_key_check').all()),[]);
  deepStrictEqual(plain(inspect.prepare('PRAGMA integrity_check').all()),[{integrity_check:'ok'}]);
  const reopened=s.enqueueImport({...legacy,upstreamId:99},100);
  const active=s.accessIdentity(legacy.owner,legacy.name)!;
  notEqual(reopened.repositoryId,1);ok(s.addBound('a',active));
  equal(s.memberIdentity('a',legacy.owner,legacy.name)?.repositoryId,reopened.repositoryId);
  equal(s.memberIdentity('b',legacy.owner,legacy.name),undefined);
  equal(s.savedAddresses('b')[0].state,'reopen-required');
  equal(inspect.prepare('SELECT COUNT(*) count FROM merges WHERE repository_id=1').get()!.count,1);
});

test('generation retirement and reimport are sticky, membership epoch changes, stale exact add/import and stale job cannot publish',t=>{
  const s=openStore(database(t));t.after(()=>s.close());
  const first=s.enqueueImport({...legacy,upstreamId:7},1);
  const original=s.accessIdentity(legacy.owner,legacy.name)!;
  ok(s.addBound('a',original));ok(s.addBound('b',original));
  const epoch=s.memberIdentity('a',legacy.owner,legacy.name)!.membershipEpoch;
  ok(s.addBound('a',original));equal(s.memberIdentity('a',legacy.owner,legacy.name)!.membershipEpoch,epoch);
  const job=s.claimJob(2,100)!;ok(s.ownsCurrentJob(job,2));equal(s.ownsCurrentJob(job,102),false);
  equal(s.retireIdentity(first.repositoryId,'wrong'),false);
  equal(s.retireIdentity(first.repositoryId,original.artifactKey),true);
  equal(s.retireIdentity(first.repositoryId,original.artifactKey),false);
  equal(s.ownsCurrentJob(job,3),false);
  equal(s.writeImport(job,()=>{throw new Error('stale callback executed')}),false);
  equal(s.memberIdentity('a',legacy.owner,legacy.name),undefined);
  const second=s.enqueueImport({...legacy,upstreamId:7},4);
  const fresh=s.accessIdentity(legacy.owner,legacy.name)!;
  notEqual(second.repositoryId,first.repositoryId);notEqual(fresh.artifactKey,original.artifactKey);
  equal(s.addBound('a',original),false);
  throws(()=>s.enqueueImport({...legacy,upstreamId:7,expectedRepositoryId:first.repositoryId,expectedArtifactKey:original.artifactKey},5),{code:'conflict'});
  ok(s.addBound('a',fresh));
  notEqual(s.memberIdentity('a',legacy.owner,legacy.name)!.membershipEpoch,epoch);
  equal(s.memberIdentity('b',legacy.owner,legacy.name),undefined);
  ok(s.remove('a',legacy.owner,legacy.name));ok(s.addBound('a',fresh));
  notEqual(s.memberIdentity('a',legacy.owner,legacy.name)!.membershipEpoch,epoch);
  equal(s.savedAddresses('b')[0].state,'reopen-required');
});

test('proof quota is atomic across connections and restart, rolling window, pause and clock rollback never refund',t=>{
  const path=database(t),s=openStore(path),b=openStore(path);
  t.after(()=>b.close());t.after(()=>s.close());
  deepStrictEqual(s.reserveVisibilityCheck(10,2),{reserved:true});
  deepStrictEqual(b.reserveVisibilityCheck(11,2),{reserved:true});
  deepStrictEqual(s.reserveVisibilityCheck(12,2),{reserved:false,retryAt:3_600_010});
  deepStrictEqual(b.reserveVisibilityCheck(3,2),{reserved:false,retryAt:12});
  b.pauseVisibilityChecks(3_600_020);
  deepStrictEqual(s.reserveVisibilityCheck(3_600_010,2),{reserved:false,retryAt:3_600_020});
  const c=openStore(path);t.after(()=>c.close());
  deepStrictEqual(c.reserveVisibilityCheck(3_600_020,2),{reserved:true});
  deepStrictEqual(s.reserveVisibilityCheck(3_600_019,2),{reserved:false,retryAt:3_600_020});
  throws(()=>s.reserveVisibilityCheck(3_600_020,49));
});

test('unknown reserved key aborts v24 without renaming any rows',t=>{
  const path=database(t),db=new DatabaseSync(path);
  for(const migration of migrations.slice(0,23))db.exec(migration);
  db.exec('PRAGMA user_version=23');
  db.exec("INSERT INTO repositories(id,owner,name,default_branch,status) VALUES(1,'sample','legacy','main','active')");
  db.prepare("INSERT INTO graph_blob_parses VALUES(?,?,?,?,?)").run('retained:unexpected','blob','x.ts','v',Buffer.from('old'));
  db.close();
  throws(()=>openStore(path));
  const old=new DatabaseSync(path);t.after(()=>old.close());
  equal(old.prepare('PRAGMA user_version').get()!.user_version,23);
  equal(old.prepare('SELECT owner FROM repositories').get()!.owner,'sample');
  equal(old.prepare('SELECT repository FROM graph_blob_parses').get()!.repository,'retained:unexpected');
});


test('active artifact eviction removes only its own unshared vectors, never retained or unrelated historical vector bytes',t=>{
  const path=database(t),s=openStore(path);t.after(()=>s.close());
  s.enqueueImport({...legacy,upstreamId:9},1);
  const binding=s.accessIdentity(legacy.owner,legacy.name)!;
  const current='artifact:'+binding.artifactKey;
  const raw=new DatabaseSync(path);t.after(()=>raw.close());
  const put=raw.prepare("INSERT INTO embedding_vectors(content_hash,model,kind,dense,sparse,created_at) VALUES(?,'model','code',?,'{}',1)");
  for(const hash of ['current-only','shared','old-orphan'])put.run(hash,Buffer.from(hash));
  const unit=raw.prepare("INSERT INTO embedding_units(repository,commit_sha,path,start_line,end_line,kind,name,content_hash) VALUES(?,'pin',?,1,1,'file',?,?)");
  unit.run(current,'one.ts','one','current-only');
  unit.run(current,'two.ts','two','shared');
  unit.run('retained:old','other.ts','other','shared');
  ok(s.removeRepository(legacy.owner,legacy.name,binding.artifactKey));
  deepStrictEqual(raw.prepare('SELECT content_hash FROM embedding_vectors ORDER BY content_hash').all().map(row=>row.content_hash),['old-orphan','shared']);
  equal(raw.prepare("SELECT count(*) count FROM embedding_units WHERE repository='retained:old'").get()!.count,1);
});
