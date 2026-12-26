import { deepStrictEqual, equal, notEqual, ok, throws } from 'node:assert/strict';
import { mkdtempSync,rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { migrations,openStore } from '../src/server/store/store.ts';
import { orphanDerivedTables } from '../src/server/store/orphan-derived-keys.ts';
import { localRepositoryPath } from '../src/server/merges/inventory.ts';

const ref={owner:'sample',name:'atlas',defaultBranch:'main'};
test('a fresh verified import has one immutable, isolated artifact across new work, reads and eviction',t=>{
  const s=openStore(':memory:'); t.after(()=>s.close());
  const submitted=s.enqueueImport({...ref,upstreamId:194},1);
  const id=s.importIdentity('SAMPLE','Atlas');ok(id);equal(id.upstreamId,194);equal(id.repositoryId,submitted.repositoryId);
  equal(id.blocked,false); const current=s.repositories()[0];ok(current);equal(current.artifactKey,id.artifactKey);
  ok(!JSON.stringify(current).includes(id.artifactKey));ok(!Object.keys(current).includes('artifactKey'));
  const expected=join('/git','.public-imports',id.artifactKey,ref.owner,ref.name+'.git'); equal(localRepositoryPath('/git',current),expected);
  notEqual(localRepositoryPath('/git',ref),expected);
  deepStrictEqual(s.enqueueImport({...ref,upstreamId:194},2),{...submitted,created:false});
  const claimed=s.claimJob(2,100);ok(claimed);equal(claimed.upstreamId,194);equal(localRepositoryPath('/git',claimed),expected);
  s.completeJob(claimed);s.enqueueImport({...ref,mode:'older'},3);
  const older=s.claimJob(4,100);ok(older);equal(older.artifactKey,id.artifactKey);s.completeJob(older);
  const eviction=s.evictionCandidate();ok(eviction);equal(localRepositoryPath('/git',eviction),expected);
  equal(localRepositoryPath('/git',s.unmeasuredRepositories()[0]),expected);
  equal(s.removeRepository(ref.owner,ref.name,'00000000-0000-4000-a000-000000000001'),false);
  equal(s.removeRepository(ref.owner,ref.name,id.artifactKey),true);
  s.enqueueImport({...ref,upstreamId:321},5);notEqual(s.importIdentity(ref.owner,ref.name)?.artifactKey,id.artifactKey);
});
test('identity replacement permanently retires its generation and only explicit verified reimport creates an isolated artifact',t=>{
  const root=mkdtempSync(join(tmpdir(),'import-identity-')); t.after(()=>rmSync(root,{recursive:true,force:true}));
  const path=join(root,'catalog.db'),s=openStore(path);
  const old=s.enqueueImport({...ref,upstreamId:194},1), job=s.claimJob(1,50);ok(job);
  const key=s.importIdentity(ref.owner,ref.name)!.artifactKey;
  s.blockImportIdentity(old.repositoryId,'00000000-0000-4000-a000-000000000001');
  equal(s.importIdentity(ref.owner,ref.name)?.blocked,false);
  throws(()=>s.enqueueImport({...ref,owner:'SAMPLE',upstreamId:999},2),{code:'conflict'});
  equal(s.importIdentity(ref.owner,ref.name),undefined);
  equal(s.writeImport(job,()=>{throw Error('Unexpected publication')}),false);
  equal(s.add('visitor',ref.owner,ref.name),false);equal(s.repositories().length,0);equal(s.claimJob(999,50),undefined);
  equal(s.evictionCandidate(),undefined);equal(s.removeRepository(ref.owner,ref.name,key),false);
  s.close();const reopened=openStore(path);t.after(()=>reopened.close());
  equal(reopened.importIdentity('Sample','ATLAS'),undefined);
  throws(()=>reopened.enqueueImport(ref,3),{code:'conflict'});
  deepStrictEqual(reopened.repositories(),[]);
  const replacement=reopened.enqueueImport({...ref,upstreamId:194},4);
  notEqual(replacement.repositoryId,old.repositoryId);
  notEqual(reopened.importIdentity(ref.owner,ref.name)?.artifactKey,key);
  const raw=new DatabaseSync(path);t.after(()=>raw.close());
  equal(raw.prepare('SELECT identity_blocked FROM repositories WHERE id=?').get(old.repositoryId)?.identity_blocked,1);
  equal(raw.prepare('SELECT COUNT(*) count FROM retired_repository_addresses WHERE repository_id=?').get(old.repositoryId)?.count,1);
});
test('unknown legacy artifacts are never retroactively assigned a verified identity',t=>{
  const s=openStore(':memory:');t.after(()=>s.close());
  const {repositoryId}=s.enqueueImport(ref,1);
  equal(s.legacyImportId('SaMple','AtLaS'),repositoryId);
  throws(()=>s.enqueueImport({...ref,expectedLegacyId:repositoryId+1},1),{code:'conflict'});
  throws(()=>s.enqueueImport({...ref,upstreamId:194},2),{code:'conflict'});
  equal(s.importIdentity(ref.owner,ref.name),undefined);
  equal(localRepositoryPath('/git',s.repositories()[0]),join('/git','sample','atlas.git'));
  ok(s.claimJob(3,100));
  equal(s.removeRepository(ref.owner,ref.name),true);
  throws(()=>s.enqueueImport({...ref,expectedLegacyId:repositoryId},4),{code:'conflict'});
  equal(s.repositories().length,0);
});

test('all derived jobs stay in the bound artifact and blocking cancels in-flight publication',t=>{
  const s=openStore(':memory:');t.after(()=>s.close());
  const {repositoryId}=s.enqueueImport({...ref,upstreamId:194},1), key=s.importIdentity(ref.owner,ref.name)!.artifactKey;
  ok(s.add('saved',ref.owner,ref.name));
  const imp=s.claimJob(2,100);ok(imp);
  const merge={number:4,before:'a'.repeat(40),landed:'b'.repeat(40),url:'https://github.com/sample/atlas/pull/4',status:'ready' as const,mergedAt:'2026-01-01T00:00:00Z'};
  ok(s.publishImportedMerge(imp,merge,3));s.completeJob(imp);
  const index=s.claimIndexJob(4,100);ok(index);equal(index.artifactKey,key);equal(index.upstreamId,194);
  ok(s.publishIndex(index,[],'indexed'));
  equal(s.requestEmbedding(ref.owner,ref.name,5),1);
  const embed=s.claimEmbedJob(6,100);ok(embed);equal(embed.artifactKey,key);
  const view=s.claimViewJob(6,100);ok(view);equal(view.artifactKey,key);ok(s.completeJob(view));
  const summary=s.claimSummaryJob(6,100,5);ok(summary);equal(summary.artifactKey,key);
  s.blockImportIdentity(repositoryId,key);
  equal(s.completeJob(summary),false); equal(s.retryJob(embed,'temporary',8),false);
  equal(s.requestEmbedding(ref.owner,ref.name,8),0);
  equal(s.claimSummaryJob(1000,100,5),undefined);equal(s.claimViewJob(1000,100),undefined);
  equal(s.claimEmbedJob(1000,100),undefined);equal(s.claimIndexJob(1000,100),undefined);
  equal(s.members('saved').size,0);
  throws(()=>localRepositoryPath('/git',{...ref,artifactKey:'../legacy'}));
  throws(()=>localRepositoryPath('/git',{...ref,name:'../another',artifactKey:key}));
});

test('orphan caches remain physically retained and a newly bound import never adopts old slug caches',t=>{
  const s=openStore(':memory:');t.after(()=>s.close());
  const pin='c'.repeat(40), userRepository='sample/atlas', alias='Sample/Atlas';
  const summary={summary:'Old synthetic summary',facts:[],risk:{level:'low' as const,reasons:[]},downstream:[]};
  const record=(slug:string)=>{
    s.graph.saveParse(slug,'blob','old.ts',Buffer.from('old'));
    s.embeddings.setProgress(slug,pin,'model',{status:'done',done:1,total:1});
    s.summaries.put(slug,slug,'model',summary,0);
    s.viewCache.put({repository:slug,merge:1,before:pin,landed:pin},'old',0);
  };
  const check=(slug:string,present:boolean)=>{
    equal(s.graph.countParses(slug),present?1:0);
    equal(!!s.embeddings.progress(slug,pin,'model'),present);
    equal(!!s.summaries.get(slug),present);
    equal(!!s.viewCache.get({repository:slug,merge:1,before:pin,landed:pin}),present);
  };
  record(userRepository);record(alias);record('other/repository');
  equal(s.removeRepository(ref.owner,ref.name,'invalid'),false);check(userRepository,true);
  equal(s.removeRepository(ref.owner,ref.name),false);check(userRepository,false);check(alias,true);
  record(userRepository);
  const bound=s.enqueueImport({...ref,upstreamId:194},1),binding=s.importIdentity(ref.owner,ref.name)!;
  check(userRepository,true);check(alias,true);check('other/repository',true);
  record(userRepository);record(alias);
  // Neither incorrect casing nor a mismatched key can remove a verified row or its caches.
  equal(s.removeRepository('Sample','Atlas'),false); check(alias,true);
  equal(s.removeRepository('Sample','Atlas',binding.artifactKey),false); check(alias,true);
  equal(s.removeRepository(ref.owner,ref.name,'invalid'),false);check(userRepository,true);
  s.blockImportIdentity(bound.repositoryId,binding.artifactKey);
  equal(s.removeRepository(ref.owner,ref.name,binding.artifactKey),false); check(userRepository,true);
  equal(s.removeRepository('Sample','Atlas'),false);check(alias,true);
});

test('large case-variant orphan sets remain physically retained without adopting or losing nearby keys',t=>{
  const s=openStore(':memory:');t.after(()=>s.close());
  const owner='abcdefghijk',name='atlas';
  const variants=Array.from({length:1100},(_,i)=>[...owner].map((ch,bit)=>(i&(1<<bit))?ch.toUpperCase():ch).join('')+'/'+name);
  for(const slug of variants)s.graph.saveParse(slug,'blob','a.ts',Buffer.from('old'));
  s.graph.saveParse(owner+'/'+name+'-other','blob','a.ts',Buffer.from('keep'));
  s.enqueueImport({...ref,owner,name,upstreamId:195},1);
  for(const slug of variants)equal(s.graph.countParses(slug),1,slug);
  equal(s.graph.countParses(owner+'/'+name+'-other'),1);
});

test('every orphan store has a binary index for next-key seeks and exact deletion',t=>{
  const db=new DatabaseSync(':memory:');t.after(()=>db.close());
  db.exec('PRAGMA foreign_keys=ON');
  for(const migration of migrations)db.exec(migration);
  for(const table of orphanDerivedTables){
    const seek=db.prepare(`EXPLAIN QUERY PLAN SELECT repository,repository=? COLLATE NOCASE AS matches FROM ${table}
       WHERE repository>? COLLATE BINARY ORDER BY repository COLLATE BINARY LIMIT 1`).all('fixture/abc','fixture/a');
    const remove=db.prepare(`EXPLAIN QUERY PLAN DELETE FROM ${table} WHERE repository=? COLLATE BINARY`).all('fixture/abc');
    ok(seek.some(row=>String(row.detail).includes('SEARCH '+table)&&String(row.detail).includes('repository>?')),table);
    ok(!seek.some(row=>String(row.detail).includes('USE TEMP B-TREE')),table);
    ok(remove.some(row=>String(row.detail).includes('SEARCH '+table)&&String(row.detail).includes('repository=?')),table);
  }
});
