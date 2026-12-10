import { deepStrictEqual, strictEqual } from 'node:assert/strict';
import { test } from 'node:test';
import { openStore } from '../src/server/store/store.ts';
import { isVisitorId, newVisitorId } from '../src/server/visitors/index.ts';

const seed = [
  { owner: 'acme', name: 'one', defaultBranch: 'main', merges: [] },
  { owner: 'acme', name: 'two', defaultBranch: 'main', merges: [] },
];

test('visitor ids are 128 random bits in base64url', () => {
  const id = newVisitorId();
  strictEqual(id.length, 22);
  strictEqual(isVisitorId(id), true);
  strictEqual(isVisitorId('x'.repeat(21)), false);
  strictEqual(isVisitorId(`${id.slice(0, 21)}!`), false);
  strictEqual(newVisitorId() === id, false);
});

test('a visitor is stored when they first add a repository, once', (context) => {
  const store = openStore(':memory:', seed);
  context.after(() => store.close());
  const id = newVisitorId();
  deepStrictEqual([...store.members(id)], []);
  strictEqual(store.add(id, 'acme', 'missing'), false);
  strictEqual(store.visitorCount(), 0);
  store.add(id, 'acme', 'one');
  store.add(id, 'acme', 'two');
  store.add(id, 'acme', 'one');
  strictEqual(store.visitorCount(), 1);
});

test('visitors with an empty collection are removed after 30 days', (context) => {
  const store = openStore(':memory:', seed);
  context.after(() => store.close());
  const day = 24 * 60 * 60 * 1000;
  const [kept, emptied] = [newVisitorId(), newVisitorId()];
  store.add(kept, 'acme', 'one');
  store.add(emptied, 'acme', 'one');
  store.remove(emptied, 'acme', 'one');
  strictEqual(store.pruneVisitors(Date.now() + 29 * day, 30 * day), 0);
  strictEqual(store.pruneVisitors(Date.now() + 31 * day, 30 * day), 1);
  deepStrictEqual([...store.members(kept)], ['acme/one']);
  strictEqual(store.visitorCount(), 1);
});

test('each visitor holds their own members and removing affects only the caller', (context) => {
  const store = openStore(':memory:', seed);
  context.after(() => store.close());
  const [a, b] = [newVisitorId(), newVisitorId()];
  strictEqual(store.add(a, 'acme', 'one'), true);
  strictEqual(store.add(a, 'acme', 'one'), true);
  strictEqual(store.add(b, 'acme', 'one'), true);
  strictEqual(store.add(b, 'acme', 'two'), true);
  strictEqual(store.add(a, 'acme', 'missing'), false);
  deepStrictEqual([...store.members(a)], ['acme/one']);
  deepStrictEqual([...store.members(b)].sort(), ['acme/one', 'acme/two']);
  strictEqual(store.remove(a, 'acme', 'one'), true);
  strictEqual(store.remove(a, 'acme', 'one'), false);
  deepStrictEqual([...store.members(a)], []);
  deepStrictEqual([...store.members(b)].sort(), ['acme/one', 'acme/two']);
  strictEqual(store.repositories().length, 2);
});

test('removing a repository from the server clears it from every collection', (context) => {
  const store = openStore(':memory:', seed);
  context.after(() => store.close());
  const id = newVisitorId();
  store.add(id, 'acme', 'one');
  store.removeRepository('acme', 'one');
  deepStrictEqual([...store.members(id)], []);
});
