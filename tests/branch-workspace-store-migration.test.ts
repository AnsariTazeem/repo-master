import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { test, type TestContext } from 'node:test';
import { migrations } from '../src/server/store/store.ts';
import { isLiteralBranch } from '../src/server/repositories/index.ts';

// This fixture applies schema migrations directly in a disposable in-memory
// database; it does not call openStore or touch deployed data.
const v25Count = 25;
const prior = migrations.slice(0, v25Count);
const v25Digest = 'ddb98127ee298d0a24b47ebecb96b0bdba40fd77363995d2bf63612bad61f5e2';
const uuid = (n: number) => '00000000-0000-4000-8000-' + String(n).padStart(12, '0');
const artifact = (n: number) => 'branch-workspace:' + uuid(n);
const sha40 = 'a'.repeat(40);
const before40 = 'b'.repeat(40);
const sha64 = 'c'.repeat(64);
const before64 = 'd'.repeat(64);
const aboveSafe = 9007199254740992n;
const coreTables = [
  'branch_workspace_control', 'branch_workspace_origins', 'branch_workspaces',
  'branch_workspace_generations', 'branch_workspace_pull_requests',
] as const;
const roles = 'branch_workspace_revision_roles';
const quote = (name: string) => '"' + name.replaceAll('"', '""') + '"';
const version = (db: DatabaseSync) => db.prepare('PRAGMA user_version').get()?.user_version;
const rows = (db: DatabaseSync, table: string) =>
  db.prepare('SELECT * FROM ' + quote(table)).all().map(row => ({ ...row }));
const schema = (db: DatabaseSync) =>
  db.prepare('SELECT type,name,tbl_name,sql FROM sqlite_schema ORDER BY type,name').all().map(row => ({ ...row }));
const objects = (db: DatabaseSync) =>
  schema(db).filter(row => row.type === 'table' || row.type === 'view').map(row => String(row.name));

function applyRange(db: DatabaseSync, from: number, to: number) {
  db.exec('BEGIN IMMEDIATE');
  try {
    for (let i = from; i < to; i++) {
      db.exec(migrations[i]);
      db.exec('PRAGMA user_version=' + (i + 1));
    }
    db.exec('COMMIT');
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

function fixture(t: TestContext, enforced: 0 | 1 = 1, recursive = false): DatabaseSync {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  db.exec('PRAGMA temp_store=MEMORY; PRAGMA foreign_keys=ON; PRAGMA recursive_triggers=' + (recursive ? 'ON' : 'OFF'));
  assert.equal(db.prepare('PRAGMA temp_store').get()?.temp_store, 2);
  assert.equal(db.prepare('PRAGMA main.journal_mode').get()?.journal_mode, 'memory');
  assert.equal(db.prepare('PRAGMA foreign_keys').get()?.foreign_keys, 1);
  assert.equal(db.prepare('PRAGMA recursive_triggers').get()?.recursive_triggers, recursive ? 1 : 0);
  assert.ok(db.prepare('PRAGMA database_list').all().every(row =>
    (row.name === 'main' || row.name === 'temp') && row.file === ''));
  assert.equal(prior.length, v25Count);

  // Seed representative v23 rows before the actual shipped v24 lifecycle migration.
  applyRange(db, 0, 23);
  const repository = db.prepare(`INSERT INTO repositories
    (id,owner,name,default_branch,branch,upstream_id,artifact_key,identity_blocked,head_revision)
    VALUES(?,?,?,'main','main',?,?,?,?)`);
  repository.run(1, 'org', 'project', 12, uuid(0), 0, sha40);
  repository.run(2, 'old', 'unbound', null, null, 0, before40);
  repository.run(3, 'old', 'blocked', 13, uuid(8), 1, before40);
  db.exec(`
    INSERT INTO visitors(id,created_at) VALUES('visitor-a',1),('visitor-b',2);
    INSERT INTO collection_entries VALUES('visitor-a',1,1),('visitor-b',2,2),('visitor-b',3,3);
  `);
  db.prepare('INSERT INTO merges(repository_id,number,url,before,landed) VALUES(1,7,?,?,?)')
    .run('https://example.invalid/7', before40, sha40);
  db.exec(`
    INSERT INTO import_jobs(repository_id,branch,merge_limit,status,max_attempts,run_after,attempt_token,lease_expires_at)
      VALUES(1,'main',30,'running',3,0,'synthetic-lease',80);
    INSERT INTO import_cursors(repository_id,branch,oldest_number,newest_number)
      VALUES(1,'main',2,7);
    INSERT INTO graph_blob_parses VALUES('old/unbound','blob','x.ts','v1',X'0001FF');
  `);
  applyRange(db, 23, v25Count);
  // Stale saved intents and inactive legacy identity bytes need no repair or promotion.
  const saved = db.prepare(`INSERT INTO visitor_saved_repository_addresses
    (visitor_id,owner,name,branch,repository_id,artifact_key,added_at) VALUES(?,?,?,?,?,?,?)`);
  saved.run('visitor-a', 'gone', 'project', 'next', 901, uuid(9), 4);
  repository.run(4, 'historical', 'malformed', 14, artifact(88), 0, before40);
  saved.run('visitor-b', 'historical', 'malformed', 'main', 4, artifact(88), 5);
  const contentKey = 'artifact:' + uuid(0) + ':' + sha64;
  db.prepare('INSERT INTO embedding_vectors(content_hash,model,kind,dense,sparse,created_at) VALUES(?,\'m\',\'query\',X\'0102FF\',\'{}\',3)')
    .run(contentKey);
  db.prepare('INSERT INTO sie_cache(key,value,created_at) VALUES(?,?,4)').run(contentKey, 'synthetic-cache');
  db.prepare(`INSERT INTO storage_capacity_reservations
    (id,host_id,boot_id,device,target,bytes,inodes,owner_pid,created_at)
    VALUES(?,'synthetic-host','synthetic-boot','local-device','database',128,1,42,5)`).run(uuid(90));
  db.prepare('UPDATE repository_namespace_settings SET enforced=? WHERE id=1').run(enforced);
  assert.equal(version(db), v25Count);
  assert.deepEqual(rows(db, 'repository_namespace_settings'), [{ id: 1, format: 'virtual-v24', enforced }]);
  assert.equal(rows(db, 'retired_repository_addresses').length, 2);
  assert.ok(rows(db, 'retained_repository_keys').some(row => row.original_key === 'old/unbound'));
  assert.equal(db.prepare('PRAGMA foreign_key_check').get(), undefined);
  assert.equal(db.prepare('PRAGMA integrity_check').get()?.integrity_check, 'ok');
  assert.ok(coreTables.every(name => !objects(db).includes(name)));
  return db;
}

function snapshot(db: DatabaseSync) {
  const catalog = schema(db);
  const data = new Map(catalog.filter(row => row.type === 'table')
    .map(row => [String(row.name), rows(db, String(row.name))] as const));
  return { catalog, data };
}

function assertPreserved(db: DatabaseSync, old: ReturnType<typeof snapshot>) {
  const names = new Set(old.catalog.map(row => row.name));
  assert.deepEqual(schema(db).filter(row => names.has(row.name)), old.catalog);
  for (const [name, data] of old.data) assert.deepEqual(rows(db, name), data, name);
}

function upgrade(db: DatabaseSync) {
  assert.equal(version(db), v25Count);
  assert.equal(migrations.slice(v25Count, 26).length, 1, 'retain v26 after the shipped v25 prefix');
  applyRange(db, v25Count, 26);
  assert.equal(version(db), 26);
}

function upgraded(t: TestContext, enforced: 0 | 1 = 1, recursive = false) {
  const db = fixture(t, enforced, recursive);
  upgrade(db);
  return db;
}
function addOrigin(db: DatabaseSync, id: number | bigint = 1, upstream: number | bigint = 12, owner = 'org', name = 'project', retired = 0) {
  return db.prepare(`INSERT INTO branch_workspace_origins
    (id,upstream_id,owner,name,retired) VALUES(?,?,?,?,?)`).run(id, upstream, owner, name, retired);
}
function addWorkspace(db: DatabaseSync, id: number | bigint = 1, origin: number | bigint = 1, branch = 'main', key = artifact(0), fence: number | bigint = 1, retired = 0) {
  return db.prepare(`INSERT INTO branch_workspaces
    (id,origin_id,branch,artifact_key,fence,retired) VALUES(?,?,?,?,?,?)`).run(id, origin, branch, key, fence, retired);
}
function addGeneration(db: DatabaseSync, workspace: number | bigint = 1, generation: number | bigint = 1, head = sha40) {
  return db.prepare('INSERT INTO branch_workspace_generations(workspace_id,generation,head_oid) VALUES(?,?,?)')
    .run(workspace, generation, head);
}
function addPull(db: DatabaseSync, workspace: number | bigint = 1, generation: number | bigint = 1,
  number: number | bigint = 7, origin: number | bigint = 1, upstream: number | bigint = 12,
  branch = 'main', before = before40, landed = sha40) {
  return db.prepare(`INSERT INTO branch_workspace_pull_requests
    (workspace_id,generation,number,origin_id,upstream_id,base_branch,before_oid,landed_oid)
    VALUES(?,?,?,?,?,?,?,?)`).run(workspace, generation, number, origin, upstream, branch, before, landed);
}
const coreSnapshot = (db: DatabaseSync) => [...coreTables, roles].map(name => rows(db, name));
function refuse(db: DatabaseSync, operation: () => unknown) {
  const old = coreSnapshot(db);
  assert.throws(operation, (error: unknown) =>
    typeof error === 'object' && error !== null && 'errcode' in error &&
    typeof error.errcode === 'number' && (error.errcode & 255) === 19);
  assert.deepEqual(coreSnapshot(db), old);
}
function rejectSQL(db: DatabaseSync, sql: string, ...params: SQLInputValue[]) {
  refuse(db, () => db.prepare(sql).run(...params));
}
function seededCore(db: DatabaseSync) {
  addOrigin(db);
  addWorkspace(db);
  addGeneration(db);
  addPull(db);
}

test('actual historical v25 prefix independently produces the mixed synthetic baseline', t => {
  const db = fixture(t);
  // The first 25 shipped migrations must remain byte-for-byte unchanged.
  const actual = createHash('sha256').update(JSON.stringify(prior)).digest('hex');
  t.diagnostic('v25 migrations SHA256=' + actual);
  assert.equal(actual, v25Digest, 'historical 25-entry migration digest must remain unchanged');
  assert.equal(rows(db, 'repositories').length, 4);
  assert.equal(rows(db, 'visitor_saved_repository_addresses').length, 5);
  assert.equal(rows(db, 'import_jobs')[0].artifact_data_epoch, 0);
  assert.equal(rows(db, 'graph_blob_parses').length, 1);
  assert.equal(rows(db, 'embedding_vectors').length, 1);
  assert.equal(rows(db, 'sie_cache').length, 1);
  assert.equal(rows(db, 'storage_capacity_reservations').length, 1);
});

for (const enforced of [0, 1] as const) {
  test('append-only sealed v26 preserves every v25 table and marker ' + enforced, t => {
    const db = fixture(t, enforced);
    const old = snapshot(db);
    const names = new Set(objects(db));
    upgrade(db);
    assertPreserved(db, old);
    assert.deepEqual(objects(db).filter(name => !names.has(name)).sort(), [...coreTables, roles].sort());
    assert.deepEqual(rows(db, 'branch_workspace_control'), [{ id: 1, epoch: 1, phase: 'sealed' }]);
    for (const name of [...coreTables.slice(1), roles]) assert.deepEqual(rows(db, name), []);
    assert.equal(db.prepare('PRAGMA foreign_key_check').get(), undefined);
    assert.equal(db.prepare('PRAGMA integrity_check').get()?.integrity_check, 'ok');
  });
  test('new branch artifact keys are disjoint from legacy; reserve only new raw prefix at marker ' + enforced, t => {
    const db = upgraded(t, enforced);
    addOrigin(db);
    addWorkspace(db); // same UUID payload as existing legacy bare artifact
    assert.equal(rows(db, 'branch_workspaces')[0].artifact_key, artifact(0));
    assert.equal(db.prepare('SELECT artifact_key FROM repositories WHERE id=1').get()?.artifact_key, uuid(0));
    const legacyRepo = db.prepare(`INSERT INTO repositories
      (id,owner,name,default_branch,branch,upstream_id,artifact_key)
      VALUES(5,'other','repo','main','main',15,?)`);
    const legacySaved = db.prepare(`INSERT INTO visitor_saved_repository_addresses
      (visitor_id,owner,name,branch,repository_id,artifact_key,added_at)
      VALUES('visitor-a','other','repo','main',5,?,6)`);
    const priorRows = ['repositories', 'visitor_saved_repository_addresses'].map(name => rows(db, name));
    refuse(db, () => legacyRepo.run(artifact(22)));
    refuse(db, () => legacySaved.run(artifact(22)));
    rejectSQL(db, `UPDATE visitor_saved_repository_addresses SET artifact_key=?
      WHERE visitor_id='visitor-a' AND owner='gone'`, artifact(22));
    rejectSQL(db, 'UPDATE repositories SET artifact_key=? WHERE id=1', artifact(22));
    rejectSQL(db, `INSERT OR REPLACE INTO repositories
      (id,owner,name,default_branch,branch,upstream_id,artifact_key)
      VALUES(1,'org','project','main','main',12,?)`, artifact(22));
    rejectSQL(db, `INSERT OR REPLACE INTO visitor_saved_repository_addresses
      (visitor_id,owner,name,branch,repository_id,artifact_key,added_at)
      VALUES('visitor-a','org','project','main',1,?,7)`, artifact(22));
    assert.deepEqual(['repositories', 'visitor_saved_repository_addresses'].map(name => rows(db, name)), priorRows);
    // No backfill or blanket breakage of previously malformed raw legacy bytes.
    db.exec(`UPDATE repositories SET artifact_key=artifact_key,last_used_at=100 WHERE id=4;
      UPDATE visitor_saved_repository_addresses SET artifact_key=artifact_key,added_at=101
        WHERE visitor_id='visitor-b' AND owner='historical'`);
    assert.equal(db.prepare('SELECT artifact_key FROM repositories WHERE id=4').get()?.artifact_key, artifact(88));
    assert.equal(db.prepare("SELECT artifact_key FROM visitor_saved_repository_addresses WHERE owner='historical'").get()?.artifact_key, artifact(88));
    legacyRepo.run(uuid(22));
    legacySaved.run(uuid(22));
    assert.equal(db.prepare('SELECT artifact_key FROM repositories WHERE id=5').get()?.artifact_key, uuid(22));
    assert.equal(db.prepare("SELECT artifact_key FROM visitor_saved_repository_addresses WHERE owner='other'").get()?.artifact_key, uuid(22));
  });
}

test('origin and workspace identities are exact and literal, with provider-observed branch and prefixed UUID4', t => {
  const db = upgraded(t);
  addOrigin(db);
  const literals = [
    ...['main', 'Main', 'feature/a', 'é', 'e\u0301', 'é'.repeat(100)],
    'release/+next@2027', '@', 'HEAD', '-leading', 'x'.repeat(201), '\u00e9'.repeat(101),
  ];
  assert.ok(literals.every(isLiteralBranch));
  for (const [i, branch] of literals.entries())
    addWorkspace(db, i + 1, 1, branch, artifact(i));
  assert.deepEqual(rows(db, 'branch_workspaces').map(row => row.branch), literals);
  // Both workspace and composite PR base-branch facts preserve full literal UTF-8 identity.
  for (const branch of literals.slice(-2)) {
    const found = db.prepare('SELECT id FROM branch_workspaces WHERE branch=? COLLATE BINARY').get(branch);
    assert.ok(found);
    const workspace = Number(found.id);
    addGeneration(db, workspace);
    addPull(db, workspace, 1, 7, 1, 12, branch);
    assert.deepEqual({ ...db.prepare('SELECT base_branch FROM branch_workspace_pull_requests WHERE workspace_id=?').get(workspace) }, { base_branch: branch });
  }
  for (const owner of ['', '-bad', 'bad/name', 'K', 'x'.repeat(40), 'x\0y'])
    refuse(db, () => addOrigin(db, 90, 90, owner, 'repo'));
  for (const name of ['', '.', '..', 'repo.git', 'a/b', 'é', 'x'.repeat(101), 'x\0y'])
    refuse(db, () => addOrigin(db, 90, 90, 'other', name));
  refuse(db, () => addOrigin(db, 90, 90, 'ORG', 'PROJECT'));
  refuse(db, () => addOrigin(db, 90, 12, 'other', 'project'));
  refuse(db, () => addOrigin(db, 0, 90, 'other', 'project'));
  refuse(db, () => addOrigin(db, -1, 90, 'other', 'project'));
  refuse(db, () => addOrigin(db, aboveSafe, 90, 'other', 'project'));
  refuse(db, () => addOrigin(db, 90, 0, 'other', 'project'));
  refuse(db, () => addOrigin(db, 90, aboveSafe, 'other', 'project'));
  refuse(db, () => addOrigin(db, 90, 90, 'other', 'project', 1));
  for (const branch of ['', 'a\0b', '/a', 'a/', 'a//b', '.a', 'a/.b', 'a.lock', 'a.lock/b',
    'a..b', 'a@{b', 'a.', 'a b', 'a\tb', 'a\u001fb', 'a\u007fb', 'a~b', 'a^b', 'a:b',
    'a?b', 'a*b', 'a[b', 'a\\b']) {
    assert.equal(isLiteralBranch(branch), false, JSON.stringify(branch));
    refuse(db, () => addWorkspace(db, 90, 1, branch, artifact(90)));
  }
  // The original JavaScript string must be validated before SQLite binds text.
  assert.equal(isLiteralBranch('\ud800'), false);
  for (const key of [uuid(90), 'artifact:' + uuid(90), 'BRANCH-WORKSPACE:' + uuid(90),
    'branch-workspace:aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaA', artifact(90).replace('-4000-', '-5000-'),
    artifact(90).replace('-8000-', '-7000-'), artifact(90) + '\0', artifact(0)])
    refuse(db, () => addWorkspace(db, 90, 1, 'other', key));
  refuse(db, () => addWorkspace(db, 90, 1, 'main', artifact(90)));
  refuse(db, () => addWorkspace(db, 90, 900, 'other', artifact(90)));
  refuse(db, () => addWorkspace(db, 0, 1, 'other', artifact(90)));
  refuse(db, () => addWorkspace(db, -1, 1, 'other', artifact(90)));
  refuse(db, () => addWorkspace(db, aboveSafe, 1, 'other', artifact(90)));
  refuse(db, () => addWorkspace(db, 90, aboveSafe, 'other', artifact(90)));
  refuse(db, () => addWorkspace(db, 90, 1, 'other', artifact(90), 0));
  refuse(db, () => addWorkspace(db, 90, 1, 'other', artifact(90), aboveSafe));
  refuse(db, () => addWorkspace(db, 90, 1, 'other', artifact(90), 1, 1));
});

test('full lower hexadecimal pins and composite PR provenance produce exact read-only role metadata', t => {
  const db = upgraded(t);
  seededCore(db);
  addWorkspace(db, 2, 1, 'Main', artifact(2));
  addGeneration(db, 2, 1, sha64);
  addPull(db, 2, 1, 7, 1, 12, 'Main', before64, sha64);
  addOrigin(db, 2, 20, 'other', 'project');
  addWorkspace(db, 3, 2, 'main', artifact(3));
  addGeneration(db, 3);
  for (const pin of ['', 'a'.repeat(39), 'a'.repeat(41), 'a'.repeat(63), 'a'.repeat(65),
    'A'.repeat(40), 'g'.repeat(40), 'é'.repeat(20), sha40 + '\0'])
    refuse(db, () => addGeneration(db, 1, 2, pin));
  for (const pin of ['A'.repeat(40), '0'.repeat(39), sha40 + '\0', sha64])
    refuse(db, () => addPull(db, 1, 1, 8, 1, 12, 'main', pin, sha40));
  for (const pin of ['A'.repeat(40), 'g'.repeat(40), '0'.repeat(39), 'é'.repeat(20), sha40 + '\0', sha64])
    refuse(db, () => addPull(db, 1, 1, 8, 1, 12, 'main', before40, pin));
  refuse(db, () => addPull(db, 2, 1, 8, 1, 12, 'Main', before40, sha40)); // 40-character pins cannot enter a 64-character generation
  refuse(db, () => addPull(db, 1, 1, 8, 1, 12, 'main', before64, sha64)); // same format as generation
  refuse(db, () => addPull(db, 1, 2, 8)); // absent generation
  refuse(db, () => addPull(db, 1, 1, 8, 1, 12, 'Main')); // wrong literal branch
  refuse(db, () => addPull(db, 1, 1, 8, 1, 20)); // wrong upstream
  refuse(db, () => addPull(db, 1, 1, 8, 2, 20)); // valid foreign origin, wrong workspace
  refuse(db, () => addPull(db, 1, 1, 0));
  refuse(db, () => addPull(db, 1, 1, aboveSafe));
  refuse(db, () => addPull(db, 1, aboveSafe, 8));
  refuse(db, () => addPull(db, aboveSafe, 1, 8));
  refuse(db, () => addPull(db, 1, 1, 8, aboveSafe));
  refuse(db, () => addPull(db, 1, 1, 8, 1, aboveSafe));
  refuse(db, () => addGeneration(db, 1, 0));
  refuse(db, () => addGeneration(db, 1, aboveSafe));
  refuse(db, () => addGeneration(db, aboveSafe, 1));
  refuse(db, () => addGeneration(db, 999, 1));
  const actual = db.prepare(`SELECT workspace_id,generation,pr_number,role,oid FROM branch_workspace_revision_roles
    ORDER BY workspace_id,generation,pr_number,role`).all().map(row => Object.values(row));
  assert.deepEqual(actual, [
    [1,1,0,'head',sha40], [1,1,7,'before',before40], [1,1,7,'landed',sha40],
    [2,1,0,'head',sha64], [2,1,7,'before',before64], [2,1,7,'landed',sha64],
    [3,1,0,'head',sha40],
  ]);
  assert.throws(() => db.exec(`INSERT INTO branch_workspace_revision_roles
    (workspace_id,generation,pr_number,role,oid) VALUES(3,1,7,'landed','${sha40}')`), /view/i);
  assert.equal(db.prepare('PRAGMA foreign_key_check').get(), undefined);
});

for (const recursive of [false, true]) {
  test('immutable rows and every unique key resist replacement, recursive_triggers=' + Number(recursive), t => {
    const db = upgraded(t, 1, recursive);
    seededCore(db);
    assert.equal(db.prepare('PRAGMA recursive_triggers').get()?.recursive_triggers, Number(recursive));
    rejectSQL(db, "INSERT OR REPLACE INTO branch_workspace_control(id,epoch,phase) VALUES(1,99,'sealed')");
    rejectSQL(db, `INSERT OR REPLACE INTO branch_workspace_origins(id,upstream_id,owner,name)
      VALUES(1,90,'other','repo')`);
    rejectSQL(db, `INSERT OR REPLACE INTO branch_workspace_origins(id,upstream_id,owner,name)
      VALUES(90,90,'ORG','PROJECT')`);
    rejectSQL(db, `INSERT OR REPLACE INTO branch_workspace_origins(id,upstream_id,owner,name)
      VALUES(90,12,'other','repo')`);
    rejectSQL(db, "INSERT OR REPLACE INTO branch_workspaces(id,origin_id,branch,artifact_key) VALUES(1,1,'other',?)", artifact(90));
    rejectSQL(db, "INSERT OR REPLACE INTO branch_workspaces(id,origin_id,branch,artifact_key) VALUES(90,1,'main',?)", artifact(90));
    rejectSQL(db, "INSERT OR REPLACE INTO branch_workspaces(id,origin_id,branch,artifact_key) VALUES(90,1,'other',?)", artifact(0));
    rejectSQL(db, 'INSERT OR REPLACE INTO branch_workspace_generations(workspace_id,generation,head_oid) VALUES(1,1,?)', before40);
    rejectSQL(db, `INSERT OR REPLACE INTO branch_workspace_pull_requests
      (workspace_id,generation,number,origin_id,upstream_id,base_branch,before_oid,landed_oid)
      VALUES(1,1,7,1,12,'main',?,?)`, sha40, before40);
    for (const name of coreTables) rejectSQL(db, 'DELETE FROM ' + quote(name));
    rejectSQL(db, "UPDATE branch_workspace_origins SET owner='ORG' WHERE id=1");
    rejectSQL(db, 'UPDATE branch_workspace_origins SET upstream_id=91 WHERE id=1');
    rejectSQL(db, "UPDATE branch_workspaces SET branch='Main' WHERE id=1");
    rejectSQL(db, 'UPDATE branch_workspaces SET artifact_key=? WHERE id=1', artifact(90));
    rejectSQL(db, 'UPDATE branch_workspace_generations SET head_oid=? WHERE workspace_id=1', before40);
    rejectSQL(db, 'UPDATE branch_workspace_pull_requests SET landed_oid=? WHERE workspace_id=1', before40);
  });
}

test('hidden SQLite rowid aliases cannot replace immutable generation and pull request facts', t => {
  for (const recursive of [false, true]) {
    const db = upgraded(t, 1, recursive);
    assert.equal(db.prepare('PRAGMA recursive_triggers').get()?.recursive_triggers, Number(recursive));
    addOrigin(db);
    addWorkspace(db);
    addGeneration(db); // Generation one has no PR child to block a hidden-rowid replacement.
    addGeneration(db, 1, 3);
    addPull(db, 1, 3);
    const before = coreSnapshot(db);
    for (const alias of ['rowid', '_rowid_', 'oid']) {
      const rejectAlias = (operation: () => unknown) => {
        assert.throws(operation, (error: unknown) =>
          error instanceof Error && 'errcode' in error && typeof error.errcode === 'number' &&
          (error.errcode & 255) === 1 && error.message.includes('has no column named ' + alias));
        assert.deepEqual(coreSnapshot(db), before);
      };
      rejectAlias(() => db.prepare(`INSERT OR REPLACE INTO branch_workspace_generations
        (${alias},workspace_id,generation,head_oid) VALUES(1,1,2,?)`).run(before40));
      rejectAlias(() => db.prepare(`INSERT OR REPLACE INTO branch_workspace_pull_requests
        (${alias},workspace_id,generation,number,origin_id,upstream_id,base_branch,before_oid,landed_oid)
        VALUES(1,1,3,8,1,12,'main',?,?)`).run(sha40, before40));
    }
    for (const name of ['branch_workspace_generations', 'branch_workspace_pull_requests']) {
      const metadata = db.prepare('PRAGMA table_list').all().find(row => row.schema === 'main' && row.name === name);
      assert.equal(metadata?.wr, 1);
      assert.equal(metadata?.strict, 1);
    }
    assert.deepEqual(coreSnapshot(db), before);
    assert.equal(db.prepare('PRAGMA foreign_key_check').get(), undefined);
    assert.equal(db.prepare('PRAGMA integrity_check').get()?.integrity_check, 'ok');
  }
});

test('sealed epoch and irreversible retirement fence new facts, while historical roles remain', t => {
  const db = upgraded(t);
  seededCore(db);
  rejectSQL(db, "UPDATE branch_workspace_control SET phase='active',epoch=2");
  rejectSQL(db, 'UPDATE branch_workspace_control SET epoch=1');
  rejectSQL(db, 'UPDATE branch_workspace_control SET epoch=?', aboveSafe);
  db.exec('UPDATE branch_workspace_control SET epoch=2');
  rejectSQL(db, 'UPDATE branch_workspace_control SET epoch=1');
  const previous = rows(db, roles);
  rejectSQL(db, 'UPDATE branch_workspace_origins SET retired=1 WHERE id=1');
  rejectSQL(db, 'UPDATE branch_workspaces SET retired=1 WHERE id=1');
  db.exec('UPDATE branch_workspaces SET fence=2 WHERE id=1');
  rejectSQL(db, 'UPDATE branch_workspaces SET fence=1 WHERE id=1');
  rejectSQL(db, 'UPDATE branch_workspaces SET retired=1 WHERE id=1');
  db.exec('UPDATE branch_workspaces SET retired=1,fence=3 WHERE id=1');
  rejectSQL(db, 'UPDATE branch_workspaces SET retired=0,fence=4 WHERE id=1');
  refuse(db, () => addGeneration(db, 1, 2));
  refuse(db, () => addPull(db, 1, 1, 8));
  refuse(db, () => addWorkspace(db, 1, 1, 'new', artifact(90)));
  refuse(db, () => addWorkspace(db, 2, 1, 'new', artifact(0)));
  addWorkspace(db, 2, 1, 'main', artifact(2));
  rejectSQL(db, 'UPDATE branch_workspace_origins SET retired=1 WHERE id=1');
  db.exec('UPDATE branch_workspaces SET retired=1,fence=2 WHERE id=2');
  db.exec('UPDATE branch_workspace_origins SET retired=1 WHERE id=1');
  rejectSQL(db, 'UPDATE branch_workspace_origins SET retired=0 WHERE id=1');
  refuse(db, () => addOrigin(db, 1, 12, 'org', 'project'));
  refuse(db, () => addWorkspace(db, 3, 1, 'main', artifact(3)));
  addOrigin(db, 2, 12, 'org', 'project');
  addWorkspace(db, 3, 2, 'main', artifact(3));
  assert.deepEqual(rows(db, roles), previous);
  assert.deepEqual(rows(db, 'branch_workspace_control'), [{ id: 1, epoch: 2, phase: 'sealed' }]);
});

test('initial and exhausted workspace fences reserve the maximum for irreversible retirement', t => {
  const db = upgraded(t);
  const maximum = Number.MAX_SAFE_INTEGER;
  const lastActive = maximum - 1;

  seededCore(db);
  const historicalRoles = rows(db, roles);
  assert.equal(rows(db, 'branch_workspaces')[0].fence, 1);

  // Explicit noninitial fences cannot create workspaces.
  for (const fence of [2, lastActive, maximum])
    refuse(db, () => addWorkspace(db, 90, 1, 'other', artifact(90), fence));

  // Omission still defaults to one.
  db.prepare(`INSERT INTO branch_workspaces(id,origin_id,branch,artifact_key)
    VALUES(2,1,'next',?)`).run(artifact(2));
  assert.equal(db.prepare('SELECT fence FROM branch_workspaces WHERE id=2').get()?.fence, 1);

  const advance = db.prepare(`UPDATE branch_workspaces SET fence=?
    WHERE id=? AND retired=0 AND fence=?`);
  const retire = db.prepare(`UPDATE branch_workspaces SET retired=1,fence=?
    WHERE id=? AND retired=0 AND fence=?`);

  refuse(db, () => advance.run(maximum, 1, 1));
  assert.equal(advance.run(lastActive, 1, 1).changes, 1);
  refuse(db, () => advance.run(maximum, 1, lastActive));
  refuse(db, () => advance.run(aboveSafe, 1, lastActive));
  refuse(db, () => retire.run(lastActive, 1, lastActive));

  const beforeStale = coreSnapshot(db);
  assert.equal(advance.run(2, 1, 1).changes, 0);
  assert.equal(retire.run(maximum, 1, 1).changes, 0);
  assert.deepEqual(coreSnapshot(db), beforeStale);
  rejectSQL(db, 'UPDATE branch_workspace_origins SET retired=1 WHERE id=1');

  // The reserved maximum remains available for terminal retirement.
  assert.equal(retire.run(maximum, 1, lastActive).changes, 1);
  const terminalRow = db.prepare('SELECT fence,retired FROM branch_workspaces WHERE id=1').get();
  assert.ok(terminalRow);
  assert.deepEqual({ ...terminalRow }, { fence: maximum, retired: 1 });

  const terminal = coreSnapshot(db);
  assert.equal(retire.run(maximum, 1, lastActive).changes, 0);
  assert.deepEqual(coreSnapshot(db), terminal);
  rejectSQL(db, 'UPDATE branch_workspaces SET fence=fence WHERE id=1');
  rejectSQL(db, 'UPDATE branch_workspaces SET fence=? WHERE id=1', lastActive);
  rejectSQL(db, 'UPDATE branch_workspaces SET retired=0 WHERE id=1');
  refuse(db, () => addGeneration(db, 1, 2));
  refuse(db, () => addPull(db, 1, 1, 8));

  // The remaining child still prevents origin retirement.
  rejectSQL(db, 'UPDATE branch_workspace_origins SET retired=1 WHERE id=1');
  assert.equal(retire.run(2, 2, 1).changes, 1);
  db.exec('UPDATE branch_workspace_origins SET retired=1 WHERE id=1');
  rejectSQL(db, 'UPDATE branch_workspace_origins SET retired=0 WHERE id=1');
  assert.deepEqual(rows(db, roles), historicalRoles);
  assert.equal(db.prepare('PRAGMA foreign_key_check').get(), undefined);
  assert.equal(db.prepare('PRAGMA integrity_check').get()?.integrity_check, 'ok');
});

test('a mid-migration schema collision leaves the exact synthetic v25 transaction intact', t => {
  const db = fixture(t);
  assert.equal(migrations.slice(v25Count, 26).length, 1, 'retain v26 after the shipped v25 prefix');
  db.exec("CREATE TABLE branch_workspace_generations(sentinel TEXT); INSERT INTO branch_workspace_generations VALUES('retained')");
  const old = snapshot(db);
  const names = objects(db);
  assert.throws(() => applyRange(db, v25Count, 26), /already exists/i);
  assert.equal(version(db), v25Count);
  assert.deepEqual(objects(db), names);
  assertPreserved(db, old);
  assert.equal(db.prepare('PRAGMA foreign_key_check').get(), undefined);
});
