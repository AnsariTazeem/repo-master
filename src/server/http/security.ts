import type { FastifyInstance } from 'fastify';

/** Largest accepted request body, in bytes. */
export const maxBodyBytes = 16 * 1024;

export const securityHeaders = {
  'content-security-policy':
    "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; object-src 'none'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'",
  'x-content-type-options': 'nosniff',
  'referrer-policy': 'no-referrer',
  'x-frame-options': 'DENY',
} as const;

/** Adds the security headers to every response. */
export function applySecurity(app: FastifyInstance) {
  app.addHook('onSend', async (_request, reply) => {
    reply.headers(securityHeaders);
  });
}
