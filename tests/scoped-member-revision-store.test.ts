import { equal, ok } from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { createMemberRevisionReader } from '../src/server/store/member-revision.ts';
import { openStore } from '../src/server/store/store.ts';

test('revision selection uses the captured member and preserves a caller-owned transaction', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'repo-master-revision-'));
  const path = join(dir, 'state.sqlite');
  const store = openStore(path, [], { verifiedRuntime: true });
  const raw = new DatabaseSync(path);
  t.after(() => { raw.close(); store.close(); rmSync(dir, { recursive: true, force: true }); });

  const owner = 'fixture', head = 'a'.repeat(40), pin = 'b'.repeat(40);
  const add = (name: string, upstreamId: number) => {
    store.enqueueImport({ owner, name, defaultBranch: 'main', branch: 'topic', upstreamId }, 1);
    const member = store.addBoundReceipt('visitor', store.accessIdentity(owner, name)!)!;
    ok(member);
    raw.prepare('UPDATE repositories SET head_revision=? WHERE id=?').run(head, member.repositoryId);
    return member;
  };
  const selected = add('selected', 1), other = add('other', 2);
  const insert = raw.prepare('INSERT INTO merges(repository_id,number,url,before,landed,status,history_listed) VALUES(?,1,?,?,?,?,0)');
  insert.run(selected.repositoryId, 'https://example.test/pr/1', head, pin, 'queued');
  insert.run(other.repositoryId, 'https://example.test/pr/1', head, pin, 'ready');
  const scope = { visitorId: 'visitor', member: selected };
  equal(store.memberRevision(scope, head)?.catalogued, true);
  equal(store.memberRevision(scope, pin)?.catalogued, false);
  equal(store.memberRevision({ ...scope, visitorId: 'stranger' }, head), undefined);

  const read = createMemberRevisionReader(raw);
  raw.exec('BEGIN IMMEDIATE');
  try {
    raw.prepare("UPDATE merges SET status='partial' WHERE repository_id=?").run(selected.repositoryId);
    const result = read(scope, pin);
    ok(result);
    equal(result.revision, pin);
    equal(result.catalogued, true);
    equal(result.repository.artifactKey, selected.artifactKey);
    equal('merges' in result.repository, false);
    equal(raw.isTransaction, true);
  } finally {
    if (raw.isTransaction) raw.exec('ROLLBACK');
  }
  equal(store.memberRevision(scope, pin)?.catalogued, false);
});
