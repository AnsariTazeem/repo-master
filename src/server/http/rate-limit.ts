import type { FastifyReply, FastifyRequest } from 'fastify';

export interface RateLimitSettings {
  /** Imports one client may start per hour; unset or 0 means unlimited. */
  importPerHour?: number;
  /** Chat questions and retrievals one client may make per minute; unset or 0 means unlimited. */
  chatPerMinute?: number;
  /** Chat messages one visitor may send per day; unset or 0 means unlimited. */
  chatPerDay?: number;
  /** Overviews one visitor may generate per day; unset or 0 means unlimited. */
  overviewPerDay?: number;
  /** Name of the request header a trusted proxy sets to the client address; unset ignores all such headers. */
  trustProxy?: string;
  now?: () => number;
  /** Narrow internal resource bounds for deterministic fixture tests. */
  stateLimits?: Partial<AdmissionStateLimits>;
}

export type LimitKind = 'import' | 'chat' | 'chatDaily' | 'overviewDaily';

const day = 86_400_000;
const windows: Record<LimitKind, number> = { import: 3_600_000, chat: 60_000, chatDaily: day, overviewDaily: day };
const messages: Record<LimitKind, string> = {
  import: 'Too many repository imports from your address.',
  chat: 'Too many questions from your address.',
  chatDaily: 'You have reached the daily limit of chat messages. Try again tomorrow.',
  overviewDaily: 'You have reached the daily limit of generated overviews. Try again tomorrow.',
};

export { parseLimit, parseTrustProxy } from '../config/index.ts';

/** The client address: the last entry of the trusted proxy header when configured, else the socket address. */
export function clientAddress(request: Pick<FastifyRequest, 'headers' | 'ip'>, trustProxy?: string): string {
  if (trustProxy) {
    const header = request.headers[trustProxy];
    const entries = (Array.isArray(header) ? header.join(',') : (header ?? '')).split(',').map((entry) => entry.trim());
    const last = entries.at(-1);
    if (last) return last;
  }
  return request.ip;
}

interface AdmissionStateLimits {
  keys: number;
  stamps: number;
  stampsPerKey: number;
  keyBytes: number;
  clientChars: number;
  reapsPerTake: number;
}

const stateDefaults: Readonly<AdmissionStateLimits> = {
  // At most the old sweep threshold: below resource pressure we never need to
  // reap another identity, matching the original policy even on clock rollback.
  keys: 10_000,
  stamps: 131_072,
  stampsPerKey: 4_096,
  keyBytes: 4 * 1024 * 1024,
  clientChars: 256,
  reapsPerTake: 32,
};
const pressureRetrySeconds = 5;
const pressureMessage = 'Requests are temporarily limited. Try again shortly.';
const kinds: readonly LimitKind[] = ['import', 'chat', 'chatDaily', 'overviewDaily'];

type StateUsage = { keys: number; stamps: number; keyBytes: number };
const emptyUsage = (): StateUsage => ({ keys: 0, stamps: 0, keyBytes: 0 });
type Bucket = {
  key: string;
  kind: LimitKind;
  bytes: number;
  stamps: number[];
  // May differ from the last inserted stamp after a wall-clock rollback.
  expires: number;
  firstExpiry: number;
  // A past, unrelated reclamation may have removed older history for this
  // identity. If time goes back across that boundary, do not mint allowance.
  birthFloor: number;
  heapIndex: number;
};
type Admission = { wait: number; pressure?: true };
const pressure = (): Admission => ({ wait: pressureRetrySeconds, pressure: true });

/** One indexed expiry entry per live bucket. The heap never accumulates
 * tombstones on touch. A bucket can only be reaped when every stamp expired
 * according to the clock used by the original sliding-window limiter. */
function createExpiryHeap() {
  const entries: Bucket[] = [];
  const swap = (left: number, right: number) => {
    [entries[left], entries[right]] = [entries[right], entries[left]];
    entries[left].heapIndex = left;
    entries[right].heapIndex = right;
  };
  const up = (start: number) => {
    let at = start;
    while (at > 0) {
      const parent = Math.floor((at - 1) / 2);
      if (entries[parent].expires <= entries[at].expires) break;
      swap(parent, at);
      at = parent;
    }
  };
  const down = (start: number) => {
    let at = start;
    while (true) {
      const left = at * 2 + 1;
      if (left >= entries.length) break;
      const right = left + 1;
      const child = right < entries.length && entries[right].expires < entries[left].expires ? right : left;
      if (entries[at].expires <= entries[child].expires) break;
      swap(at, child);
      at = child;
    }
  };
  const fix = (entry: Bucket) => {
    up(entry.heapIndex);
    down(entry.heapIndex);
  };
  return {
    first: () => entries[0],
    size: () => entries.length,
    add(entry: Bucket) {
      entry.heapIndex = entries.length;
      entries.push(entry);
      up(entry.heapIndex);
    },
    increase(entry: Bucket, expires: number) {
      // The last expiry can only increase on an admitted append, even if
      // wall time went backwards. Only a downward heap repair can be needed.
      if (expires <= entry.expires) return;
      entry.expires = expires;
      down(entry.heapIndex);
    },
    remove(entry: Bucket) {
      const at = entry.heapIndex;
      const last = entries.pop()!;
      entry.heapIndex = -1;
      if (last === entry) return;
      entries[at] = last;
      last.heapIndex = at;
      fix(last);
    },
  };
}

export function createRateLimiter(settings: RateLimitSettings = {}) {
  const now = settings.now ?? Date.now;
  const allowed: Record<LimitKind, number> = {
    import: settings.importPerHour ?? 0,
    chat: settings.chatPerMinute ?? 0,
    chatDaily: settings.chatPerDay ?? 0,
    overviewDaily: settings.overviewPerDay ?? 0,
  };
  // Internal test settings can only narrow these resource bounds; they are
  // deliberately not request parameters or another environment-limit policy.
  const limits = { ...stateDefaults };
  for (const name of Object.keys(stateDefaults) as Array<keyof AdmissionStateLimits>) {
    const value = settings.stateLimits?.[name];
    if (typeof value === 'number' && Number.isSafeInteger(value) && value > 0) {
      limits[name] = Math.min(value, stateDefaults[name]);
    }
  }
  const hits = new Map<string, Bucket>();
  const heap = createExpiryHeap();
  const total = emptyUsage();
  const used: Record<LimitKind, StateUsage> = {
    import: emptyUsage(), chat: emptyUsage(), chatDaily: emptyUsage(), overviewDaily: emptyUsage(),
  };
  const addUsage = (kind: LimitKind, field: keyof StateUsage, amount: number) => {
    total[field] += amount;
    used[kind][field] += amount;
  };

  // Keep a small share of each resource available to other enabled classes,
  // while letting a busy class share the rest. Only new obligations consume
  // space: this never deletes or resets a previously admitted allowance.
  const shares: StateUsage = {
    keys: Math.floor(limits.keys / (kinds.length * 2)),
    stamps: Math.floor(limits.stamps / (kinds.length * 2)),
    keyBytes: Math.floor(limits.keyBytes / (kinds.length * 2)),
  };
  const guaranteedRoom = (kind: LimitKind): StateUsage => {
    let otherEnabled = 0;
    for (const other of kinds) if (other !== kind && allowed[other] > 0) otherEnabled += 1;
    return {
      keys: limits.keys - shares.keys * otherEnabled,
      stamps: limits.stamps - shares.stamps * otherEnabled,
      keyBytes: limits.keyBytes - shares.keyBytes * otherEnabled,
    };
  };
  const reserveFloor: Record<LimitKind, StateUsage> = {
    import: guaranteedRoom('import'), chat: guaranteedRoom('chat'),
    chatDaily: guaranteedRoom('chatDaily'), overviewDaily: guaranteedRoom('overviewDaily'),
  };
  const hasRoom = (kind: LimitKind, field: keyof StateUsage, amount: number) => {
    const projected = total[field] + amount;
    // Every other enabled class reserves between zero and its fixed share.
    // Below this conservative threshold even the maximum reserved space
    // fits. At pressure compute the exact same current deficits as before.
    if (projected <= reserveFloor[kind][field]) return true;
    if (projected > limits[field]) return false;
    const share = shares[field];
    let reserved = 0;
    for (const other of kinds) {
      if (other !== kind && allowed[other] > 0) reserved += Math.max(0, share - used[other][field]);
    }
    return projected + reserved <= limits[field];
  };
  const remove = (bucket: Bucket) => {
    hits.delete(bucket.key);
    heap.remove(bucket);
    addUsage(bucket.kind, 'keys', -1);
    addUsage(bucket.kind, 'stamps', -bucket.stamps.length);
    addUsage(bucket.kind, 'keyBytes', -bucket.bytes);
  };
  let lastReaped = 0;
  let reclaimedThrough = -Infinity;
  const reap = (time: number) => {
    // Count removed entries, not the number of identities in the map.
    while (lastReaped < limits.reapsPerTake) {
      const first = heap.first();
      if (!first || first.expires > time) break;
      remove(first);
      reclaimedThrough = Math.max(reclaimedThrough, time);
      lastReaped += 1;
    }
  };
  const room = (kind: LimitKind, bytes: number, existing: boolean) =>
    existing ? hasRoom(kind, 'stamps', 1) :
      hasRoom(kind, 'keys', 1) && hasRoom(kind, 'stamps', 1) && hasRoom(kind, 'keyBytes', bytes);

  function decide(kind: LimitKind, client: string): Admission | undefined {
    lastReaped = 0;
    const max = allowed[kind];
    if (!max) return undefined;
    const time = now();
    const window = windows[kind];
    if (!Number.isSafeInteger(time) || Math.abs(time) > Number.MAX_SAFE_INTEGER - window) return pressure();
    if (typeof client !== 'string' || client.length > limits.clientChars) return pressure();
    const key = kind + ':' + client;
    // A conservative UTF-16 payload upper bound, separate from the bucket,
    // array, heap and Map overhead that the absolute key/stamp caps bound.
    const bytes = key.length * 2;
    let bucket = hits.get(key);
    const knownFloor = bucket?.birthFloor;
    if (time < (knownFloor ?? reclaimedThrough)) return pressure();
    if (bucket) {
      if (bucket.expires <= time) {
        remove(bucket);
        bucket = undefined;
      } else if (bucket.firstExpiry <= time) {
        // Preserve insertion order across clock rollbacks. Only allocate a
        // replacement array when something expired; discard its old backing
        // store, rather than accumulating expired slots behind a cursor.
        const recent: number[] = [];
        let firstExpiry = Infinity;
        for (const at of bucket.stamps) {
          if (time - at < window) {
            recent.push(at);
            firstExpiry = Math.min(firstExpiry, at + window);
          }
        }
        addUsage(kind, 'stamps', recent.length - bucket.stamps.length);
        bucket.stamps = recent;
        bucket.firstExpiry = firstExpiry;
        // Latest expiry is still live, so the heap entry is unchanged.
      }
      if (bucket) {
        if (bucket.stamps.length >= max) {
          return { wait: Math.max(1, Math.ceil((bucket.stamps[0] + window - time) / 1000)) };
        }
        if (bucket.stamps.length >= limits.stampsPerKey) return pressure();
      }
    }
    if (!room(kind, bytes, !!bucket)) {
      reap(time);
      if (!room(kind, bytes, !!bucket)) return pressure();
    }
    if (bucket) {
      const expires = time + window;
      bucket.stamps.push(time);
      bucket.firstExpiry = Math.min(bucket.firstExpiry, expires);
      addUsage(kind, 'stamps', 1);
      if (expires > bucket.expires) heap.increase(bucket, expires);
    } else {
      bucket = { key, kind, bytes, stamps: [time], expires: time + window, firstExpiry: time + window, birthFloor: knownFloor ?? reclaimedThrough, heapIndex: -1 };
      hits.set(key, bucket);
      heap.add(bucket);
      addUsage(kind, 'keys', 1);
      addUsage(kind, 'stamps', 1);
      addUsage(kind, 'keyBytes', bytes);
    }
    return undefined;
  }
  const take = (kind: LimitKind, client: string): number | undefined => decide(kind, client)?.wait;
  const decideDaily = (kind: 'chatDaily' | 'overviewDaily', request: Pick<FastifyRequest, 'headers' | 'ip' | 'visitorId'>) =>
    decide(kind, request.visitorId ? 'visitor:' + request.visitorId : clientAddress(request, settings.trustProxy));
  const takeDaily = (kind: 'chatDaily' | 'overviewDaily', request: Pick<FastifyRequest, 'headers' | 'ip' | 'visitorId'>): number | undefined =>
    decideDaily(kind, request)?.wait;

  // Overview generation already has its own computed fallback. It needs to
  // distinguish shared state pressure from this visitor's exhausted allowance.
  const takeOverview = (request: Pick<FastifyRequest, 'headers' | 'ip' | 'visitorId'>): number | 'busy' | undefined => {
    const result = decideDaily('overviewDaily', request);
    return result?.pressure ? 'busy' : result?.wait;
  };

  // The legacy dual debit remains conservative, even if either half refuses.
  // Shared resource pressure is not the visitor's personal quota.
  const guard = (kind: LimitKind) => async (request: FastifyRequest, reply: FastifyReply) => {
    const daily = kind === 'chatDaily' || kind === 'overviewDaily';
    const results = daily ? [decideDaily(kind, request)] : [decide(kind, clientAddress(request, settings.trustProxy))];
    if (!daily && request.visitorId) results.push(decide(kind, 'visitor:' + request.visitorId));
    let wait: number | undefined;
    let pressured = false;
    for (const result of results) {
      if (!result) continue;
      wait = Math.max(wait ?? 0, result.wait);
      pressured ||= !!result.pressure;
    }
    if (wait === undefined) return;
    return reply.code(429).header('retry-after', String(wait)).send({
      error: pressured ? pressureMessage : messages[kind], retryAfterSeconds: wait,
    });
  };

  // Internal aggregate for deterministic resource tests; never a route or a
  // customer identity, and not part of public process diagnostics.
  const stateUsage = () => ({ ...total, expiryEntries: heap.size(), lastReaped });
  return { take, takeDaily, takeOverview, guard, stateUsage };
}
