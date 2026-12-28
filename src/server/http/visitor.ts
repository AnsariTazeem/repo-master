import type { FastifyInstance, FastifyRequest } from 'fastify';
import { isVisitorId, newVisitorId, visitorCookie, visitorIdFromCookie } from '../visitors/index.ts';
import { isApiRequest, isHealthRequest } from './security.ts';

declare module 'fastify' {
  interface FastifyRequest {
    /** The anonymous visitor making an API request; set only when collections are enabled. */
    visitorId?: string;
  }
}

const isSecure = (request: FastifyRequest) => request.protocol === 'https' || String(request.headers['x-forwarded-proto'] ?? '').split(',')[0].trim() === 'https';

/**
 * Gives API requests other than the liveness check a visitor id. A well-formed cookie value is accepted as is, even when nothing is
 * stored for it yet; a missing or malformed value is replaced by a new id. Nothing is written here: a visitor
 * is stored when they add a repository.
 */
export function registerVisitors(app: FastifyInstance) {
  app.decorateRequest('visitorId', undefined);
  app.addHook('onRequest', async (request, reply) => {
    if (!isApiRequest(request) || isHealthRequest(request)) return;
    reply.header('vary', 'cookie');
    const presented = visitorIdFromCookie(request.headers.cookie);
    if (presented && isVisitorId(presented)) {
      request.visitorId = presented;
      return;
    }
    const issued = newVisitorId();
    request.visitorId = issued;
    reply.header('set-cookie', visitorCookie(issued, isSecure(request)));
  });
}
