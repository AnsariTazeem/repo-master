import type { FastifyInstance } from 'fastify';
import { isApiRequest } from './security.ts';

const windowSize = 512;

export interface RouteTiming {
  count: number;
  p50Ms: number;
  p95Ms: number;
}

const percentile = (sorted: number[], fraction: number) => sorted[Math.min(sorted.length - 1, Math.ceil(sorted.length * fraction) - 1)];
const round = (value: number) => Math.round(value * 10) / 10;

/** Response times per route over the latest requests, reported as the median and the 95th percentile. */
export function createRouteMetrics() {
  const samples = new Map<string, { durations: number[]; count: number }>();
  return {
    record(route: string, ms: number) {
      const entry = samples.get(route) ?? { durations: [], count: 0 };
      entry.count += 1;
      entry.durations.push(ms);
      if (entry.durations.length > windowSize) entry.durations.shift();
      samples.set(route, entry);
    },
    report(): Record<string, RouteTiming> {
      return Object.fromEntries(
        [...samples].sort(([a], [b]) => a.localeCompare(b)).map(([route, { durations, count }]) => {
          const sorted = [...durations].sort((a, b) => a - b);
          return [route, { count, p50Ms: round(percentile(sorted, 0.5)), p95Ms: round(percentile(sorted, 0.95)) }];
        }),
      );
    },
  };
}

export type RouteMetrics = ReturnType<typeof createRouteMetrics>;

/** Adds a `server-timing` header with the total handling time to API replies and records it per route. */
export function applyTiming(app: FastifyInstance, metrics: RouteMetrics) {
  app.addHook('onSend', async (request, reply) => {
    if (!isApiRequest(request)) return;
    const own = reply.getHeader('server-timing');
    const total = `total;dur=${round(reply.elapsedTime)}`;
    reply.header('server-timing', own ? `${own}, ${total}` : total);
  });
  app.addHook('onResponse', async (request, reply) => {
    const route = request.routeOptions.url;
    if (route && isApiRequest(request)) metrics.record(route, reply.elapsedTime);
  });
}
