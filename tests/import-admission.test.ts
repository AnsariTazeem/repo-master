import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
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

