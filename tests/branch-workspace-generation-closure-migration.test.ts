import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test, type TestContext } from 'node:test';
import { migrations, openStore } from '../src/server/store/store.ts';

const v26Count = 26;
const v26Digest = 'ffbb4f34c93606d1559b149b891162b2c492650df86820ae6d1e529a2a97b1ac';
const head = 'a'.repeat(40);
const before = 'b'.repeat(40);
const closureTable = 'branch_workspace_generation_closures';
const tables = ['repositories', 'repository_namespace_settings', 'branch_workspace_origins',
  'branch_workspaces', 'branch_workspace_generations', 'branch_workspace_pull_requests',
  'branch_workspace_revision_roles'] as const;
const version = (db: DatabaseSync) => db.prepare('PRAGMA user_version').get()?.user_version;
const rows = (db: DatabaseSync, table: string) => db.prepare('SELECT * FROM ' + table).all().map(row => ({ ...row }));
const schema = (db: DatabaseSync) =>
  db.prepare('SELECT type,name,tbl_name,sql FROM sqlite_schema ORDER BY type,name').all().map(row => ({ ...row }));
const snapshot = (db: DatabaseSync) => tables.map(table => rows(db, table));

function v26Fixture(t: TestContext) {
  assert.equal(createHash('sha256').update(JSON.stringify(migrations.slice(0, v26Count))).digest('hex'), v26Digest);
  const dir = mkdtempSync(join(tmpdir(), 'repo-workspace-closure-'));
  t.after(async () => { const { rm } = await import('node:fs/promises'); await rm(dir, { recursive: true }); });
  const path = join(dir, 'store.sqlite');
  const db = new DatabaseSync(path);
  try {
    db.exec('PRAGMA foreign_keys=ON; BEGIN IMMEDIATE');
    for (let i = 0; i < v26Count; i++) {
      db.exec(migrations[i]);
      db.exec('PRAGMA user_version=' + (i + 1));
    }
    db.exec("INSERT INTO repositories(id,owner,name,default_branch,status) VALUES(1,'old','repository','main','active')");
    db.exec("INSERT INTO branch_workspace_origins(id,upstream_id,owner,name,retired) VALUES(1,12,'org','project',0)");
    const addWorkspace = db.prepare('INSERT INTO branch_workspaces(id,origin_id,branch,artifact_key,fence,retired) VALUES(?,?,?,?,1,0)');
    addWorkspace.run(1, 1, 'main', 'branch-workspace:00000000-0000-4000-8000-000000000001');
    addWorkspace.run(2, 1, 'Main', 'branch-workspace:00000000-0000-4000-8000-000000000002');
    const addGeneration = db.prepare('INSERT INTO branch_workspace_generations(workspace_id,generation,head_oid) VALUES(?,?,?)');
    for (const generation of [1, 3, 5]) addGeneration.run(1, generation, head);
    addGeneration.run(2, 1, head);
    db.prepare('INSERT INTO branch_workspace_pull_requests(workspace_id,generation,number,origin_id,upstream_id,base_branch,before_oid,landed_oid) VALUES(1,1,7,1,12,?,?,?)')
      .run('main', before, head);
    db.exec('COMMIT');
    assert.equal(version(db), v26Count);
    assert.equal(db.prepare('PRAGMA foreign_key_check').get(), undefined);
    return { path, catalog: schema(db), retained: snapshot(db) };
  } finally { db.close(); }
}

test('upgrades and reopens the v26 Store with an empty inert generation closure catalogue', t => {
  const old = v26Fixture(t);
  openStore(old.path).close();
  const db = new DatabaseSync(old.path);
  try {
    db.exec('PRAGMA foreign_keys=ON');
    assert.equal(version(db), 27);
    const names = new Set(old.catalog.map(row => row.name));
    assert.deepEqual(schema(db).filter(row => names.has(row.name)), old.catalog);
    assert.deepEqual(snapshot(db), old.retained);
    assert.deepEqual(rows(db, closureTable), []);
    db.exec('INSERT INTO branch_workspace_generation_closures VALUES(1,3)');
    assert.deepEqual(snapshot(db), old.retained);
    const addGeneration = db.prepare('INSERT INTO branch_workspace_generations VALUES(?,?,?)');
    assert.throws(() => addGeneration.run(1, 2, head), /closure frontier/);
    assert.deepEqual(snapshot(db), old.retained);
    addGeneration.run(1, 6, head);
    addGeneration.run(2, 2, head);
    assert.deepEqual(rows(db, closureTable), [{ workspace_id: 1, generation: 3 }]);
    assert.equal(db.prepare('PRAGMA foreign_key_check').get(), undefined);
    assert.equal(db.prepare('PRAGMA integrity_check').get()?.integrity_check, 'ok');
  } finally { db.close(); }
  openStore(old.path).close();
  const reopened = new DatabaseSync(old.path);
  try {
    assert.equal(version(reopened), 27);
    assert.deepEqual(rows(reopened, closureTable), [{ workspace_id: 1, generation: 3 }]);
    assert.equal(reopened.prepare('SELECT count(*) AS n FROM branch_workspace_generations').get()?.n, 6);
    assert.equal(reopened.prepare('PRAGMA integrity_check').get()?.integrity_check, 'ok');
  } finally { reopened.close(); }
});

test('retains exact PR revision roles from later generations across Store reopening', t => {
  const old = v26Fixture(t);
  const laterHead = 'c'.repeat(40);
  const intermediate = 'd'.repeat(40);
  const expectedRoles = [
    [1, 1, 0, 'head', head],
    [1, 1, 7, 'before', before],
    [1, 1, 7, 'landed', head],
    [1, 3, 0, 'head', head],
    [1, 5, 0, 'head', head],
    [1, 6, 0, 'head', laterHead],
    [1, 6, 8, 'before', head],
    [1, 6, 8, 'landed', intermediate],
    [1, 6, 9, 'before', intermediate],
    [1, 6, 9, 'landed', laterHead],
    [2, 1, 0, 'head', head],
  ];
  const verify = (db: DatabaseSync) => {
    assert.equal(version(db), 27);
    assert.deepEqual(rows(db, 'branch_workspace_control'), [{ id: 1, epoch: 1, phase: 'sealed' }]);
    const actualRoles = db.prepare(
      'SELECT workspace_id,generation,pr_number,role,oid FROM branch_workspace_revision_roles ORDER BY workspace_id,generation,pr_number,role',
    ).all().map(row => [row.workspace_id, row.generation, row.pr_number, row.role, row.oid]);
    assert.deepEqual(actualRoles, expectedRoles);
    assert.deepEqual(db.prepare(
      'SELECT workspace_id,generation FROM branch_workspace_generation_closures ORDER BY workspace_id,generation',
    ).all().map(row => [row.workspace_id, row.generation]), [[1, 3], [1, 6]]);
    assert.equal(db.prepare('SELECT count(*) AS n FROM branch_workspace_generations').get()?.n, 5);
    assert.equal(db.prepare('SELECT count(*) AS n FROM branch_workspace_pull_requests').get()?.n, 3);
    assert.equal(db.prepare('PRAGMA foreign_key_check').get(), undefined);
    assert.equal(db.prepare('PRAGMA integrity_check').get()?.integrity_check, 'ok');
  };

  openStore(old.path).close();
  const db = new DatabaseSync(old.path);
  try {
    db.exec('PRAGMA foreign_keys=ON');
    db.prepare('INSERT INTO branch_workspace_generation_closures VALUES(?,?)').run(1, 3);
    db.prepare('INSERT INTO branch_workspace_generations VALUES(?,?,?)').run(1, 6, laterHead);
    const addPull = db.prepare(
      'INSERT INTO branch_workspace_pull_requests(workspace_id,generation,number,origin_id,upstream_id,base_branch,before_oid,landed_oid) VALUES(?,?,?,?,?,?,?,?)',
    );
    addPull.run(1, 6, 8, 1, 12, 'main', head, intermediate);
    addPull.run(1, 6, 9, 1, 12, 'main', intermediate, laterHead);
    db.prepare('INSERT INTO branch_workspace_generation_closures VALUES(?,?)').run(1, 6);
    verify(db);
  } finally { db.close(); }
  openStore(old.path).close();
  const reopened = new DatabaseSync(old.path);
  try { verify(reopened); } finally { reopened.close(); }
});

test('a conflicting final schema object rolls the Store migration back to v26', t => {
  const old = v26Fixture(t);
  const fixture = new DatabaseSync(old.path);
  let beforeSchema: ReturnType<typeof schema>;
  try {
    fixture.exec('CREATE TRIGGER branch_workspace_pr_closed_high AFTER INSERT ON branch_workspace_pull_requests BEGIN SELECT 1; END');
    beforeSchema = schema(fixture);
  } finally { fixture.close(); }
  assert.throws(() => openStore(old.path).close(), /already exists/i);
  const db = new DatabaseSync(old.path);
  try {
    assert.equal(version(db), 26);
    assert.deepEqual(schema(db), beforeSchema!);
    assert.deepEqual(snapshot(db), old.retained);
    assert.equal(db.prepare('PRAGMA foreign_key_check').get(), undefined);
    assert.equal(db.prepare('PRAGMA integrity_check').get()?.integrity_check, 'ok');
  } finally { db.close(); }
});
