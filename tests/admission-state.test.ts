import { deepStrictEqual, ok, strictEqual } from 'node:assert/strict';
import { test } from 'node:test';
import { createRateLimiter, type LimitKind } from '../src/server/http/rate-limit.ts';
import { createApp } from '../src/server/app.ts';
import { openStore } from '../src/server/store/index.ts';
import { visitorCookieName } from '../src/server/visitors/index.ts';

test('ordinary decisions match the rolling policy, including clock rollback, across independent quotas', () => {
  const windows = { import: 3_600_000, chat: 60_000, chatDaily: 86_400_000, overviewDaily: 86_400_000 };
  const quotas = { import: 2, chat: 5, chatDaily: 7, overviewDaily: 3 };
  const kinds = Object.keys(windows) as LimitKind[];
  const reference = new Map<string, number[]>();
  let time = 100_000;
  const limit = createRateLimiter({ importPerHour: 2, chatPerMinute: 5, chatPerDay: 7, overviewPerDay: 3, now: () => time });
  const deltas = [0, 1, 1_000, 8_500, 59_999, -10_000, 0, 500, -60_000, 181];
  const ids = ['one', 'two', 'x:y', 'x\ny'];
  let random = 7;
  const next = (n: number) => { random = (Math.imul(random, 1664525) + 1013904223) >>> 0; return (random >>> 12) % n; };
  for (let i = 0; i < 600; i++) {
    time += deltas[next(deltas.length)];
    const kind = kinds[next(kinds.length)];
    const id = ids[next(ids.length)];
    const key = JSON.stringify([kind, id]);
    const recent = (reference.get(key) ?? []).filter(at => time - at < windows[kind]);
    const wait = recent.length >= quotas[kind] ? Math.max(1, Math.ceil((recent[0] + windows[kind] - time) / 1000)) : undefined;
    if (wait === undefined) recent.push(time);
    reference.set(key, recent);
    strictEqual(limit.take(kind, id), wait);
    strictEqual(limit.stateUsage().expiryEntries, limit.stateUsage().keys);
  }
});

test('insertion order survives rollback and a partially expired bucket; equality frees its final entry', () => {
  let time = 40_000;
  const limit = createRateLimiter({ chatPerMinute: 2, stateLimits: { keys: 1 }, now: () => time });
  const a = () => limit.take('chat', 'a');
  strictEqual(a(), undefined);
  time = 10_000;
  strictEqual(a(), undefined);
  time = 60_000;
  strictEqual(a(), 40);
  time = 70_000;
  strictEqual(a(), undefined);
  strictEqual(limit.stateUsage().stamps, 2);
  time = 100_000;
  strictEqual(a(), undefined);
  time = 160_000;
  strictEqual(limit.take('chat', 'b'), undefined);
  strictEqual(limit.stateUsage().keys, 1);
});

test('resource pressure never evicts a live identity, clears a debit, or creates a second expiry entry', () => {
  let time = 0;
  const limit = createRateLimiter({ chatPerMinute: 2, stateLimits: { keys: 2, stamps: 3 }, now: () => time });
  const take = (name: string) => limit.take('chat', name);
  strictEqual(take('a'), undefined);
  strictEqual(take('b'), undefined);
  strictEqual(take('a'), undefined);
  const full = limit.stateUsage();
  for (const name of ['c', 'd', 'a-longer-name', 'b']) {
    const wait = take(name);
    ok(Number.isSafeInteger(wait) && wait! > 0);
    deepStrictEqual(limit.stateUsage(), full);
  }
  strictEqual(take('a'), 60);
  time = 60_000;
  strictEqual(take('c'), undefined);
  strictEqual(limit.stateUsage().expiryEntries, limit.stateUsage().keys);
});

test('one bounded reap can free an expired bucket without draining a backlog or evicting active keys', () => {
  let time = 0;
  const limit = createRateLimiter({ chatPerMinute: 50, stateLimits: { keys: 3, reapsPerTake: 1 }, now: () => time });
  for (const key of ['a', 'b', 'c']) strictEqual(limit.take('chat', key), undefined);
  time = 60_000;
  for (const key of ['d', 'e', 'f']) {
    strictEqual(limit.take('chat', key), undefined);
    const usage = limit.stateUsage();
    strictEqual(usage.lastReaped, 1);
    strictEqual(usage.keys, 3);
    strictEqual(usage.expiryEntries, 3);
  }
  ok(limit.take('chat', 'g')! > 0);
  strictEqual(limit.stateUsage().lastReaped, 0);
});

test('key bytes, per-key stamps and disabled kinds are separately bounded', () => {
  const limit = createRateLimiter({ chatPerMinute: 1000, stateLimits: { keyBytes: 16, stampsPerKey: 2, clientChars: 5 }, now: () => 1 });
  const take = (key: string) => limit.take('chat', key);
  strictEqual(take('abc'), undefined);
  strictEqual(take('abc'), undefined);
  const usage = limit.stateUsage();
  strictEqual(usage.keyBytes, 16);
  deepStrictEqual([usage.keys, usage.expiryEntries, usage.stamps], [1, 1, 2]);
  for (const key of ['abc', 'd', 'lengthy']) ok(take(key)! > 0);
  strictEqual(limit.take('overviewDaily', 'lengthy'), undefined);
  deepStrictEqual(limit.stateUsage(), usage);
});

test('a busy class leaves admission room for another enabled class, and its old keys stay debited', () => {
  const limit = createRateLimiter({ importPerHour: 1, chatPerMinute: 1, stateLimits: { keys: 8 }, now: () => 0 });
  for (let i = 0; i < 7; i++) strictEqual(limit.take('chat', String(i)), undefined);
  ok(limit.take('chat', 'other')! > 0);
  strictEqual(limit.take('import', 'separate'), undefined);
  strictEqual(limit.take('chat', '0'), 60);
  strictEqual(limit.take('import', 'separate'), 3600);
  strictEqual(limit.stateUsage().keys, 8);
});

test('address and visitor keep independent debits even when the other part cannot admit; no internal limit is returned', async (context) => {
  let now = 0;
  const store = openStore(':memory:', []);
  const app = createApp({ store, visitors: store, limits: { chatPerMinute: 1, now: () => now, stateLimits: { keys: 3 } } });
  context.after(async () => { await app.close(); store.close(); });
  const submit = (remoteAddress: string, visitor: string) => app.inject({
    method: 'POST', url: '/api/chat', remoteAddress, headers: { cookie: visitorCookieName + '=' + visitor },
    payload: { repository: 'acme/app', question: 'hello' },
  });
  const alice = 'AAAAAAAAAAAAAAAAAAAAAA';
  const bob = 'BBBBBBBBBBBBBBBBBBBBBB';
  const carol = 'CCCCCCCCCCCCCCCCCCCCCC';
  strictEqual((await submit('127.0.0.1', alice)).statusCode, 404);
  // An address already at its own quota still charges a previously unused visitor.
  strictEqual((await submit('127.0.0.1', bob)).headers['retry-after'], '60');
  const refused = await submit('127.0.0.2', bob);
  strictEqual(refused.statusCode, 429);
  deepStrictEqual(refused.json(), { error: 'Requests are temporarily limited. Try again shortly.', retryAfterSeconds: 60 });
  strictEqual(refused.headers['retry-after'], '60');
  now = 60_000;
  strictEqual((await submit('127.0.0.2', carol)).statusCode, 404);
});

test('invalid clock values fail closed without retaining a key; finite ordinary time can recover', () => {
  let time = Infinity;
  const limiter = createRateLimiter({ chatPerMinute: 1, now: () => time });
  for (const value of [Infinity, NaN, Number.MAX_VALUE]) {
    time = value;
    ok(limiter.take('chat', 'a')! > 0);
    strictEqual(limiter.stateUsage().keys, 0);
  }
  time = 10;
  strictEqual(limiter.take('chat', 'a'), undefined);
});

test('rollback after pressure reclamation never mints allowance from forgotten history', () => {
  let time = 0;
  const limit = createRateLimiter({ chatPerMinute: 2, stateLimits: { keys: 2 }, now: () => time });
  const take = (name: string) => limit.take('chat', name);
  strictEqual(take('former'), undefined);
  strictEqual(take('former'), undefined);
  time = 40_000;
  strictEqual(take('continuous'), undefined);
  time = 60_000;
  strictEqual(take('new'), undefined); // Old obligations genuinely expired under pressure.
  time = 20_000;
  // A known, continuous key still has exact rolling behavior. An absent or
  // newly created key cannot use the backward clock to re-open forgotten state.
  strictEqual(take('continuous'), undefined);
  strictEqual(take('continuous'), 80);
  const state = limit.stateUsage();
  for (const key of ['former', 'new', 'unseen']) {
    const wait = take(key);
    ok(Number.isSafeInteger(wait) && wait! > 0);
  }
  deepStrictEqual(limit.stateUsage(), state);
  time = 60_000;
  strictEqual(take('new'), undefined);
});

test('the reserve threshold is only a fast path; exact mixed-class capacity remains available above it', () => {
  let time = 0;
  const limit = createRateLimiter({
    chatPerMinute: 30, importPerHour: 3, chatPerDay: 3, overviewPerDay: 3,
    stateLimits: { stamps: 16 }, now: () => time,
  });
  // 16 stamps, three other enabled classes => maximum reserve of six.
  // The next chat append projects 11 total, greater than the conservative
  // floor of ten, but one import stamp reduced its true remaining reserve.
  for (let i = 0; i < 9; i++) strictEqual(limit.take('chat', 'visitor'), undefined);
  strictEqual(limit.take('import', 'imp'), undefined);
  strictEqual(limit.take('chat', 'visitor'), undefined);
  strictEqual(limit.stateUsage().stamps, 11);
  ok(limit.take('chat', 'visitor')! > 0);
  for (const kind of ['chatDaily', 'overviewDaily'] as const) {
    strictEqual(limit.take(kind, 'daily'), undefined);
    strictEqual(limit.take(kind, 'daily'), undefined);
  }
  strictEqual(limit.take('import', 'imp'), undefined);
  strictEqual(limit.stateUsage().stamps, 16);
  ok(limit.take('chat', 'other')! > 0);
  ok(limit.take('import', 'imp')! > 0);
  // A real chat-window expiry frees only that class's obligations.
  time = 60_000;
  strictEqual(limit.take('chat', 'visitor'), undefined);
  strictEqual(limit.stateUsage().stamps, 7);
  strictEqual(limit.stateUsage().keys, 4);
  strictEqual(limit.stateUsage().expiryEntries, 4);
});

test('increasing heap expiry reorders pressure reaping; rollback append cannot move a live bucket earlier', () => {
  let time = 0;
  const limit = createRateLimiter({ chatPerMinute: 3, stateLimits: { keys: 3, reapsPerTake: 1 }, now: () => time });
  strictEqual(limit.take('chat', 'a'), undefined);
  time = 100;
  strictEqual(limit.take('chat', 'b'), undefined);
  time = 200;
  strictEqual(limit.take('chat', 'c'), undefined);
  time = 300;
  strictEqual(limit.take('chat', 'a'), undefined);
  // The latest expiry of 'a' must stay at 60300.
  time = 150;
  strictEqual(limit.take('chat', 'a'), undefined);
  time = 60_100;
  strictEqual(limit.take('chat', 'd'), undefined); // bounded reap of expired b only
  strictEqual(limit.stateUsage().lastReaped, 1);
  strictEqual(limit.stateUsage().keys, 3);
  strictEqual(limit.stateUsage().expiryEntries, 3);
  strictEqual(limit.take('chat', 'a'), undefined); // original first stamp expired, other two still live
  strictEqual(limit.take('chat', 'a'), 1); // exact insertion-order wait on old 300 stamp
  time = 60_200;
  strictEqual(limit.take('chat', 'e'), undefined); // next expired bucket c, not a
  strictEqual(limit.stateUsage().lastReaped, 1);
  time = 59_900;
  ok(limit.take('chat', 'd')! > 0); // post-reap birth floor remains conservative
  strictEqual(limit.stateUsage().keys, 3);
  strictEqual(limit.stateUsage().expiryEntries, 3);
});
