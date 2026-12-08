import type { FastifyReply, FastifyRequest } from 'fastify';

export interface RateLimitSettings {
  /** Imports one client may start per hour; unset or 0 means unlimited. */
  importPerHour?: number;
  /** Chat questions and retrievals one client may make per minute; unset or 0 means unlimited. */
  chatPerMinute?: number;
  /** Name of the request header a trusted proxy sets to the client address; unset ignores all such headers. */
  trustProxy?: string;
  now?: () => number;
}

export type LimitKind = 'import' | 'chat';

const windows: Record<LimitKind, number> = { import: 3_600_000, chat: 60_000 };
const messages: Record<LimitKind, string> = {
  import: 'Too many repository imports from your address.',
  chat: 'Too many questions from your address.',
};

/** Reads a limit from an environment value; blank or invalid values mean unset. */
export function parseLimit(value: string | undefined): number | undefined {
  return value && /^\d{1,15}$/.test(value.trim()) ? Number(value) : undefined;
}

/** `true` and `1` select the standard forwarding header; any other text names the header; `false` and blank disable it. */
export function parseTrustProxy(value: string | undefined): string | undefined {
  const text = value?.trim().toLowerCase();
  if (!text || text === 'false' || text === '0') return undefined;
  return text === 'true' || text === '1' ? 'x-forwarded-for' : /^[a-z0-9-]{1,64}$/.test(text) ? text : undefined;
}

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
  const allowed: Record<LimitKind, number> = { import: settings.importPerHour ?? 0, chat: settings.chatPerMinute ?? 0 };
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
        if (!stamps.some((at) => time - at < windows[other.startsWith('import:') ? 'import' : 'chat'])) hits.delete(other);
      }
    }
    return undefined;
  }

  /** A route hook that answers 429 with Retry-After once the client is over the limit. */
  const guard = (kind: LimitKind) => async (request: FastifyRequest, reply: FastifyReply) => {
    const wait = take(kind, clientAddress(request, settings.trustProxy));
    if (wait === undefined) return;
    return reply.code(429).header('retry-after', String(wait)).send({ error: messages[kind], retryAfterSeconds: wait });
  };

  return { take, guard };
}
