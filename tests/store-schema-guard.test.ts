import { strict as assert } from 'node:assert';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { migrations, openStore } from '../src/server/store/store.ts';

const digest = (path: string) => createHash('sha256').update(readFileSync(path)).digest('hex');
const reject = (path: string, verifiedRuntime: boolean) => assert.throws(
  () => openStore(path, [], { verifiedRuntime }), /Unsupported database schema version/,
);
for (const mode of ['DELETE', 'WAL']) {
  for (const version of [-1, migrations.length + 1]) {
    test(`rejects incompatible ${mode} version ${version} without changing the closed database`, (t) => {
      const dir = mkdtempSync(join(tmpdir(), 'repo-schema-guard-'));
      t.after(async () => { const { rm } = await import('node:fs/promises'); await rm(dir, { recursive: true }); });
      const path = join(dir, 'store.sqlite');
      const donor = new DatabaseSync(path);
      try {
        donor.exec(`PRAGMA journal_mode=${mode}; CREATE TABLE sentinel(value BLOB); INSERT INTO sentinel VALUES(X'0001FF'); PRAGMA user_version=${version}`);
      } finally { donor.close(); }
      const before = digest(path);
      for (const verified of [false, true]) {
        reject(path, verified);
        assert.deepEqual(readdirSync(dir), ['store.sqlite']);
        assert.equal(digest(path), before);
      }
    });
  }
}

test('rejects a newer schema committed only in the WAL without changing its committed frames', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'repo-schema-wal-'));
  t.after(async () => { const { rm } = await import('node:fs/promises'); await rm(dir, { recursive: true }); });
  const path = join(dir, 'store.sqlite');
  const writer = new DatabaseSync(path);
  try {
    writer.exec(`PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0; CREATE TABLE sentinel(value); PRAGMA user_version=${migrations.length}; PRAGMA wal_checkpoint(TRUNCATE)`);
    const initial = digest(path);
    writer.exec(`BEGIN IMMEDIATE; INSERT INTO sentinel VALUES('uncheckpointed'); PRAGMA user_version=${migrations.length + 1}; COMMIT`);
    const wal = digest(path + '-wal');
    for (const verified of [false, true]) {
      reject(path, verified);
      assert.equal(digest(path), initial);
      assert.equal(digest(path + '-wal'), wal);
    }
    assert.equal(writer.prepare('SELECT value FROM sentinel').get()?.value, 'uncheckpointed');
    assert.equal(writer.prepare('PRAGMA user_version').get()?.user_version, migrations.length + 1);
  } finally { writer.close(); }
});

test('a peer advancing the schema between discovery and the writer lock leaves namespace enforcement untouched', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'repo-schema-peer-'));
  t.after(async () => { const { rm } = await import('node:fs/promises'); await rm(dir, { recursive: true }); });
  const path = join(dir, 'store.sqlite');
  // A fully legitimate released schema with a non-enforcing fixture marker.
  const initialized = openStore(path);
  initialized.close();
  const peer = new DatabaseSync(path);
  const exec = DatabaseSync.prototype.exec;
  let advanced = false;
  try {
    assert.equal(peer.prepare('SELECT enforced FROM repository_namespace_settings WHERE id=1').get()?.enforced, 0);
    DatabaseSync.prototype.exec = function (sql: string): void {
      if (!advanced && sql === 'BEGIN IMMEDIATE') {
        advanced = true;
        exec.call(peer, 'BEGIN IMMEDIATE');
        exec.call(peer, 'PRAGMA user_version = ' + (migrations.length + 1));
        exec.call(peer, 'COMMIT');
      }
      exec.call(this, sql);
    };
    reject(path, true);
    assert.equal(advanced, true);
    assert.equal(peer.prepare('PRAGMA user_version').get()?.user_version, migrations.length + 1);
    assert.equal(peer.prepare('SELECT enforced FROM repository_namespace_settings WHERE id=1').get()?.enforced, 0);
  } finally {
    DatabaseSync.prototype.exec = exec;
    peer.close();
  }
});

test('released migration count and supported namespace reopen remain compatible', (t) => {
  assert.equal(migrations.length, 27);
  const dir = mkdtempSync(join(tmpdir(), 'repo-schema-current-'));
  t.after(async () => { const { rm } = await import('node:fs/promises'); await rm(dir, { recursive: true }); });
  const path = join(dir, 'store.sqlite');
  const initial = openStore(path);
  initial.close();
  const fixture = new DatabaseSync(path);
  fixture.exec("CREATE TABLE preserved_fixture(value TEXT); INSERT INTO preserved_fixture VALUES('historic value')");
  fixture.close();
  for (const verifiedRuntime of [false, true, true, false]) {
    const store = openStore(path, [], { verifiedRuntime });
    store.close();
    const read = new DatabaseSync(path);
    try {
      assert.equal(read.prepare('PRAGMA user_version').get()?.user_version, 27);
      assert.equal(read.prepare('SELECT value FROM preserved_fixture').get()?.value, 'historic value');
      assert.equal(read.prepare('PRAGMA integrity_check').get()?.integrity_check, 'ok');
      assert.equal(read.prepare('PRAGMA foreign_key_check').get(), undefined);
    } finally { read.close(); }
  }
});
