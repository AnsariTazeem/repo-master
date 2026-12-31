import { test } from 'node:test';
import { equal, deepStrictEqual, notEqual, ok, throws } from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { DatabaseSync } from 'node:sqlite';
import { migrations, openStore } from '../src/server/store/store.ts';
import { withRepositoryFence } from '../src/server/access/index.ts';
import { indexerVersion } from '../src/server/indexing/index.ts';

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
  db.prepare("INSERT INTO repositories(id,owner,name,default_branch,branch,status,upstream_id,artifact_key) VALUES(2,'sample','bound','main','main','active',27,?)").run(artifact);
  db.exec("INSERT INTO visitors(id,created_at) VALUES('a',1),('b',2)");
  db.exec("INSERT INTO collection_entries(visitor_id,repository_id,added_at) VALUES('a',1,1),('b',1,2),('a',2,3)");
  db.exec("INSERT INTO merges(repository_id,number,url,before,landed,basis) VALUES(1,12,'https://example.test/pr/12','before','after','merge-commit')");
  db.exec("INSERT INTO import_jobs(repository_id,branch,merge_limit,status,max_attempts,run_after) VALUES(1,'main',3,'queued',3,0)");
  // The virtual quarantine preserves all original physical keys and payloads.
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
  for(const key of ['sample/legacy','sample/bound','Sample/Bound','orphan/missing']){
    const retained='retained:'+Buffer.from(key).toString('hex');
    equal(inspect.prepare('SELECT storage_key FROM retained_repository_keys WHERE original_key=?').get(key)!.storage_key,retained);
    deepStrictEqual(Buffer.from(inspect.prepare('SELECT parse FROM graph_blob_parses WHERE repository=?').get(key)!.parse as Uint8Array),Buffer.from(key));
    equal(inspect.prepare('SELECT COUNT(*) count FROM graph_blob_parses WHERE repository=?').get(retained)!.count,0);
  }
  equal(inspect.prepare('SELECT COUNT(*) count FROM graph_blob_parses WHERE repository=?').get('artifact:'+artifact)!.count,0);
  equal(inspect.prepare("SELECT body FROM overview_summaries WHERE cache_key='old-key'").get()!.body,'{}');
  // The fixture adapter may clean a new exact orphan, never a preexisting key
  // recorded by the v23 migration (even if there is no catalog row).
  s.graph.saveParse('fixture/fresh','blob','x.ts',Buffer.from('new'));
  equal(s.graph.countParses('fixture/fresh'),1);
  equal(s.removeRepository('fixture','fresh'),false);
  equal(s.graph.countParses('fixture/fresh'),0);
  equal(s.removeRepository('orphan','missing'),false);
  deepStrictEqual(Buffer.from(inspect.prepare("SELECT parse FROM graph_blob_parses WHERE repository='orphan/missing'").get()!.parse as Uint8Array),Buffer.from('orphan/missing'));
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
  const receipt=s.addBoundReceipt('a',original)!;ok(receipt);ok(s.addBound('b',original));
  const epoch=receipt.membershipEpoch;
  equal(s.memberIdentity('a',legacy.owner,legacy.name)!.membershipEpoch,epoch);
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
  const previousReceipt=s.addBoundReceipt('a',fresh)!;
  ok(s.remove('a',legacy.owner,legacy.name));const newReceipt=s.addBoundReceipt('a',fresh)!;
  notEqual(newReceipt.membershipEpoch,previousReceipt.membershipEpoch);
  equal(s.memberIdentity('a',legacy.owner,legacy.name)!.membershipEpoch,newReceipt.membershipEpoch);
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


test('verified namespace persists on reopen; old physical cache keys and blob bytes stay intact and inaccessible, including SQL write guards',t=>{
  const path=database(t),old=new DatabaseSync(path);
  old.exec('PRAGMA foreign_keys=ON');
  for(const migration of migrations.slice(0,23))old.exec(migration);
  old.exec('PRAGMA user_version=23');
  old.prepare("INSERT INTO repositories(id,owner,name,default_branch,branch,status,upstream_id,artifact_key) VALUES(2,'sample','bound','main','main','active',27,?)").run(artifact);
  old.exec("INSERT INTO visitors(id,created_at) VALUES('a',1); INSERT INTO collection_entries(visitor_id,repository_id,added_at) VALUES('a',2,1)");
  old.exec("INSERT INTO merges(repository_id,number,url,before,landed,basis) VALUES(2,12,'https://example.test/pr/12','before','after','merge-commit')");
  old.prepare("INSERT INTO import_jobs(repository_id,branch,merge_limit,status,max_attempts,run_after,kind,merge_number,index_version) VALUES(2,'',0,'done',3,0,'index',12,?)").run(indexerVersion);
  old.exec("INSERT INTO import_jobs(repository_id,branch,merge_limit,status,max_attempts,run_after,kind,merge_number) VALUES(2,'',0,'done',3,0,'embed',12),(2,'',0,'queued',3,0,'summary',12),(2,'',0,'running',3,0,'view',12)");
  old.prepare("INSERT INTO graph_blob_parses VALUES(?,?,?,?,?)").run('sample/bound','blob','x.ts',indexerVersion,Buffer.from('legacy source'));
  old.prepare("INSERT INTO overview_summaries(cache_key,repository,model,body,created_at) VALUES('old-key','sample/bound','model','{}',1)").run();
  old.prepare("INSERT INTO sie_cache(key,value,created_at) VALUES('old-key','legacy cache',1)").run();
  old.prepare("INSERT INTO embedding_vectors(content_hash,model,kind,dense,sparse,created_at) VALUES('old-key','model','query',?,'{}',1)").run(Buffer.alloc(4));
  old.close();
  const s=openStore(path,[],{verifiedRuntime:true});
  const inspect=new DatabaseSync(path);t.after(()=>inspect.close());
  equal(inspect.prepare("SELECT enforced FROM repository_namespace_settings WHERE id=1").get()!.enforced,1);
  equal(s.repositories()[0].merges[0].index?.status,'inventory-ready');
  equal(s.claimIndexJob(100,100),undefined);
  equal(s.claimEmbedJob(100,100),undefined);
  equal(s.claimSummaryJob(100,100,3),undefined);
  equal(s.claimViewJob(100,100),undefined);
  throws(()=>s.graph.readParse('sample/bound','blob','x.ts'));
  throws(()=>s.summaries.get('old-key'));
  throws(()=>s.sieCache.get('old-key'));
  throws(()=>s.embeddings.getVectors('model',['old-key']));
  throws(()=>inspect.exec("UPDATE graph_blob_parses SET parse=x'00' WHERE repository='sample/bound'"));
  throws(()=>inspect.exec("DELETE FROM overview_summaries WHERE cache_key='old-key'"));
  throws(()=>inspect.exec("DELETE FROM sie_cache WHERE key='old-key'"));
  throws(()=>inspect.exec("DELETE FROM embedding_vectors WHERE content_hash='old-key'"));
  throws(()=>inspect.exec("UPDATE repository_namespace_settings SET enforced=0 WHERE id=1"));
  const grant=s.memberIdentity('a','sample','bound')!;ok(grant);
  const scope={repository:'sample/bound',dataKey:'artifact:'+artifact,assert:()=>{
    equal(s.memberIdentity('a','sample','bound')?.membershipEpoch,grant.membershipEpoch);
  }};
  withRepositoryFence(scope,()=>{
    equal(s.graph.readParse('sample/bound','blob','x.ts'),undefined);
    equal(s.summaries.get('old-key'),undefined);
    equal(s.sieCache.get('old-key'),undefined);
    equal(s.embeddings.getVectors('model',['old-key']).size,0);
    s.graph.saveParse('sample/bound','blob','x.ts',Buffer.from('new exact artifact'));
    s.sieCache.set('old-key','fresh');
    equal(s.sieCache.get('old-key'),'fresh');
    equal(s.reindexStale('sample','bound',12,100),true);
  });
  equal(Buffer.from(inspect.prepare("SELECT parse FROM graph_blob_parses WHERE repository='sample/bound'").get()!.parse as Uint8Array).toString(),'legacy source');
  equal(inspect.prepare("SELECT count(*) n FROM graph_blob_parses WHERE repository=?").get('artifact:'+artifact)!.n,1);
  equal(inspect.prepare("SELECT value FROM sie_cache WHERE key='old-key'").get()!.value,'legacy cache');
  equal(inspect.prepare("SELECT count(*) n FROM import_jobs WHERE kind='index' AND artifact_data_epoch=0 AND status='done'").get()!.n,1);
  equal(inspect.prepare("SELECT count(*) n FROM import_jobs WHERE kind='index' AND artifact_data_epoch=1 AND status='queued'").get()!.n,1);
  const job=s.claimIndexJob(100,100)!;ok(job);
  withRepositoryFence(scope,()=>equal(s.publishIndex(job,[],'indexed',100),true));
  equal(s.requestEmbedding('sample','bound',101),1);
  equal(inspect.prepare("SELECT count(*) n FROM import_jobs WHERE kind='embed' AND artifact_data_epoch=0 AND status='done'").get()!.n,1);
  s.close();
  const reopened=openStore(path);t.after(()=>reopened.close());
  throws(()=>reopened.graph.readParse('sample/bound','blob','x.ts'));
  equal(reopened.savedAddresses('a')[0].state,'bound');
  deepStrictEqual(plain(inspect.prepare('PRAGMA integrity_check').all()),[{integrity_check:'ok'}]);
  deepStrictEqual(plain(inspect.prepare('PRAGMA foreign_key_check').all()),[]);
});

test('mixed foreground and background proof caps retry at the kth expiry, not the oldest',t=>{
  const s=openStore(database(t));t.after(()=>s.close());
  for(let i=0;i<48;i++)deepStrictEqual(s.reserveVisibilityCheck(1000+i,48),{reserved:true});
  deepStrictEqual(s.reserveVisibilityCheck(1050,36),{reserved:false,retryAt:3_601_012});
  deepStrictEqual(s.reserveVisibilityCheck(1050,48),{reserved:false,retryAt:3_601_000});
});
