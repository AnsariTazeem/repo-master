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

export function applySecurity(app: FastifyInstance, originSecret?: string) {
  if (originSecret) {
    const expected = Buffer.from(originSecret);
    app.addHook('onRequest', async (request, reply) => {
      if (!isApiRequest(request)) return;
      const header = request.headers['x-origin-secret'];
      const received = typeof header === 'string' ? Buffer.from(header) : undefined;
      if (!received || received.length !== expected.length || !timingSafeEqual(received, expected)) {
        return reply.code(403).send({ error: 'Backend access is restricted' });
      }
    });
  }
  app.addHook('onSend', async (request, reply) => {
    reply.headers(securityHeaders);
    if (isApiRequest(request)) reply.header('cache-control', 'private, no-store');
  });
}
