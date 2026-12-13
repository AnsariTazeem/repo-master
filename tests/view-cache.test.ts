import { ok, strictEqual } from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { createViewCache, viewCacheMigration } from '../src/server/views/index.ts';
import { migrations, openStore } from '../src/server/store/store.ts';

const key = (merge: number, repository = 'acme/app') => ({ repository, merge, before: 'b'.repeat(40), landed: 'c'.repeat(40) });

test('stores a view by repository, merge, revisions and analysis version', () => {
  const store = openStore(':memory:', []);
  store.viewCache.put(key(1), '{"a":1}');
  strictEqual(store.viewCache.get(key(1)), '{"a":1}');
  strictEqual(store.viewCache.get({ ...key(1), landed: 'd'.repeat(40) }), undefined);
  strictEqual(store.viewCache.get(key(2)), undefined);
  store.close();
});

test('drops the least recently used views of a repository above its cap and leaves other repositories alone', () => {
  const db = new DatabaseSync(':memory:');
  db.exec(viewCacheMigration);
  const cache = createViewCache(db, 250);
  cache.put(key(1), 'a'.repeat(100), 1);
  cache.put(key(2), 'b'.repeat(100), 2);
  cache.put(key(1, 'acme/other'), 'o'.repeat(100), 3);
  cache.get(key(1), 4);
  cache.put(key(3), 'c'.repeat(100), 5);
  strictEqual(cache.get(key(2)), undefined);
  ok(cache.get(key(1)));
  ok(cache.get(key(3)));
  ok(cache.get(key(1, 'acme/other')));
  strictEqual(cache.bytes(), 300);
  db.close();
});

test('appends the view cache migration after the shipped ones', () => {
  const view = migrations.findIndex((migration) => migration.includes('merge_views'));
  const budget = migrations.findIndex((migration) => migration.includes('sie_budget'));
  ok(view >= 0 && budget > view, `view=${view} budget=${budget} len=${migrations.length}`);
});

test('counts cached bytes and clears them with the repository', () => {
  const store = openStore(':memory:', []);
  store.viewCache.put(key(1), 'x'.repeat(100));
  store.viewCache.put(key(2, 'acme/other'), 'y'.repeat(50));
  strictEqual(store.viewCache.bytes(), 150);
  store.viewCache.removeRepository('acme/app');
  strictEqual(store.viewCache.bytes(), 50);
  store.close();
});
