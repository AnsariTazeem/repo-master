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

export function createRateLimiter(settings: RateLimitSettings = {}) {
  const now = settings.now ?? Date.now;
  const allowed: Record<LimitKind, number> = {
    import: settings.importPerHour ?? 0,
    chat: settings.chatPerMinute ?? 0,
    chatDaily: settings.chatPerDay ?? 0,
    overviewDaily: settings.overviewPerDay ?? 0,
  };
  const hits = new Map<string, number[]>();

  /** Records one request; returns the seconds to wait when the client is over its limit. */
  function take(kind: LimitKind, client: string): number | undefined {
    const max = allowed[kind];
    if (!max) return undefined;
    const time = now();
    const key = `${kind}:${client}`;
    const recent = (hits.get(key) ?? []).filter((at) => time - at < windows[kind]);
    if (recent.length >= max) {
      hits.set(key, recent);
      return Math.max(1, Math.ceil((recent[0] + windows[kind] - time) / 1000));
    }
    recent.push(time);
    hits.set(key, recent);
    if (hits.size > 10_000) {
      for (const [other, stamps] of hits) {
        if (!stamps.some((at) => time - at < windows[other.slice(0, other.indexOf(':')) as LimitKind])) hits.delete(other);
      }
    }
    return undefined;
  }

  /** Takes one of the requester's daily allowances; returns the seconds to wait when none is left. */
  function takeDaily(kind: 'chatDaily' | 'overviewDaily', request: Pick<FastifyRequest, 'headers' | 'ip' | 'visitorId'>): number | undefined {
    // A daily cap belongs to the visitor; the address stands in only when visitors are not tracked.
    return take(kind, request.visitorId ? `visitor:${request.visitorId}` : clientAddress(request, settings.trustProxy));
  }

  /** A route hook that answers 429 with Retry-After once the client is over the limit. */
  const guard = (kind: LimitKind) => async (request: FastifyRequest, reply: FastifyReply) => {
    const daily = kind === 'chatDaily' || kind === 'overviewDaily';
    const waits = daily ? [takeDaily(kind, request)] : [take(kind, clientAddress(request, settings.trustProxy))];
    if (!daily && request.visitorId) waits.push(take(kind, `visitor:${request.visitorId}`));
    const wait = waits.reduce<number | undefined>((longest, next) => (next === undefined ? longest : Math.max(longest ?? 0, next)), undefined);
    if (wait === undefined) return;
    return reply.code(429).header('retry-after', String(wait)).send({ error: messages[kind], retryAfterSeconds: wait });
  };

  return { take, takeDaily, guard };
}
