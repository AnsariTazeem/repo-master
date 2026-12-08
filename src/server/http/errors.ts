import type { FastifyInstance } from 'fastify';
import { AppError } from '../errors.ts';

/** Answers a thrown `AppError` with its mapped status and `{ error }`; every other error keeps the default handling. */
export function registerErrorHandler(app: FastifyInstance) {
  app.setErrorHandler((error, _request, reply) => {
    if (error instanceof AppError) return reply.code(error.status).send({ error: error.message });
    return reply.send(error);
  });
}
