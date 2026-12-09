import type { FastifyInstance, FastifyRequest } from 'fastify';
import { type VisitorCollections, isVisitorId, newVisitorId, visitorCookie, visitorIdFromCookie } from '../visitors/index.ts';

declare module 'fastify' {
  interface FastifyRequest {
    /** The anonymous visitor making an API request; set only when collections are enabled. */
    visitorId?: string;
  }
}

const isSecure = (request: FastifyRequest) => request.protocol === 'https' || String(request.headers['x-forwarded-proto'] ?? '').split(',')[0].trim() === 'https';

/**
 * Gives every API request a visitor id. A cookie is trusted only when it names a visitor this server
 * issued; a missing, malformed or unknown value is replaced by a new id.
 */
export function registerVisitors(app: FastifyInstance, collections: VisitorCollections, now: () => number = Date.now) {
  app.decorateRequest('visitorId', undefined);
  app.addHook('onRequest', async (request, reply) => {
    if (!request.url.startsWith('/api/')) return;
    reply.header('vary', 'cookie');
    const presented = visitorIdFromCookie(request.headers.cookie);
    if (presented && isVisitorId(presented) && collections.isIssued(presented)) {
      request.visitorId = presented;
      return;
    }
    const issued = newVisitorId();
    collections.issue(issued, now());
    request.visitorId = issued;
    reply.header('set-cookie', visitorCookie(issued, isSecure(request)));
  });
}
