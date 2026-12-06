import fastifyStatic from '@fastify/static';
import fastify from 'fastify';

export function createApp(clientRoot?: string) {
  const app = fastify();

  app.get('/api/health', () => ({ status: 'ok' }));

  if (clientRoot) app.register(fastifyStatic, { root: clientRoot });

  return app;
}
