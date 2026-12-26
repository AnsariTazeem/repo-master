import type { FastifyInstance } from 'fastify';
import { AppError, RetryableAppError } from '../errors.ts';
import { repositoryAccessReason } from './repository-access.ts';
import { maxBodyBytes } from './security.ts';

/** Reports every error as `{ error }`: application errors with their mapped status, client errors as sent, anything else as a 500. */
export function registerErrorHandler(app: FastifyInstance) {
  app.setErrorHandler((error: Error & { statusCode?: number; code?: string }, request, reply) => {
    const access = repositoryAccessReason(error);
    if (access) reply.header('x-repository-access', access);
    if (error instanceof RetryableAppError) reply.header('retry-after', String(error.retryAfterSeconds));
    if (error instanceof AppError) return reply.code(error.status).send({ error: error.message });
    const status = error.statusCode;
    if (status && status >= 400 && status < 500) {
      const message = error.code === 'FST_ERR_CTP_BODY_TOO_LARGE' ? `The request body must be at most ${maxBodyBytes} bytes.` : error.message;
      return reply.code(status).send({ error: message });
    }
    // An unexpected chat error can quote the request body. The request logger already carries its ID.
    if (request.routeOptions.url === '/api/chat') reply.log.error({ statusCode: 500 }, 'Chat request failed');
    else reply.log.error(error);
    return reply.code(500).send({ error: 'Internal server error' });
  });
}
