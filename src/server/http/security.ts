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

/** Adds the security headers to every response and reports client errors as `{ error }`. */
export function applySecurity(app: FastifyInstance) {
  app.addHook('onSend', async (_request, reply) => {
    reply.headers(securityHeaders);
  });
  app.setErrorHandler((error: Error & { statusCode?: number; code?: string }, _request, reply) => {
    const status = error.statusCode;
    if (status && status >= 400 && status < 500) {
      const message = error.code === 'FST_ERR_CTP_BODY_TOO_LARGE' ? `The request body must be at most ${maxBodyBytes} bytes.` : error.message;
      return reply.code(status).send({ error: message });
    }
    reply.log.error(error);
    return reply.code(500).send({ error: 'Internal server error' });
  });
}
