import { timingSafeEqual } from 'node:crypto';
import type { FastifyInstance, FastifyRequest } from 'fastify';

/** Largest accepted request body, in bytes. */
export const maxBodyBytes = 16 * 1024;

export const securityHeaders = {
  'content-security-policy':
    "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; object-src 'none'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'",
  'x-content-type-options': 'nosniff',
  'referrer-policy': 'no-referrer',
  'x-frame-options': 'DENY',
} as const;

export function isApiRequest(request: FastifyRequest): boolean {
  return request.routeOptions.url?.startsWith('/api/') || request.url.startsWith('/api/');
}

/** Only the registered liveness GET/HEAD is session-independent. */
export function isHealthRequest(request: FastifyRequest): boolean {
  return request.routeOptions.url === '/api/health' && (request.method === 'GET' || request.method === 'HEAD');
}

const loopback = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1']);
const forwardedHeaders = ['x-forwarded-for', 'x-real-ip', 'forwarded', 'x-origin-secret'];

/** A health check made on the server itself, not relayed by a proxy. */
export function isLocalHealthCheck(request: FastifyRequest): boolean {
  const path = request.url.split('?', 1)[0];
  return (
    path === '/api/health' &&
    loopback.has(request.socket.remoteAddress ?? '') &&
    forwardedHeaders.every((name) => request.headers[name] === undefined)
  );
}

export function applySecurity(app: FastifyInstance, originSecret?: string) {
  if (originSecret) {
    const expected = Buffer.from(originSecret);
    app.addHook('onRequest', async (request, reply) => {
      if (!isApiRequest(request) || isLocalHealthCheck(request)) return;
      const header = request.headers['x-origin-secret'];
      const received = typeof header === 'string' ? Buffer.from(header) : undefined;
      if (!received || received.length !== expected.length || !timingSafeEqual(received, expected)) {
        return reply.code(403).send({ error: 'Backend access is restricted' });
      }
    });
  }
  app.addHook('onSend', async (request, reply) => {
    reply.headers(securityHeaders);
    if (isApiRequest(request) && !reply.hasHeader('cache-control')) reply.header('cache-control', 'private, no-store');
  });
}
