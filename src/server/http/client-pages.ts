import fastifyStatic from '@fastify/static';
import type { FastifyInstance } from 'fastify';
import { parseWorkspacePath } from '../repositories/index.ts';

/** In combined client/server mode a workspace can be loaded directly as well as navigated to in the app. */
export function registerClientPages(app: FastifyInstance, root: string) {
  app.register(fastifyStatic, { root });
  app.get('/r/*', (request, reply) => {
    const pathname = request.url.split('?', 1)[0];
    if (!parseWorkspacePath(pathname)) return reply.callNotFound();
    return reply.header('cache-control', 'no-cache').sendFile('index.html', { cacheControl: false });
  });
}
