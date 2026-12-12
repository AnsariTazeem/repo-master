import type { FastifyInstance } from 'fastify';
import type { RouteContext } from '../context.ts';
import { registerChatRoutes } from './chat.ts';
import { registerMergeRoutes } from './merges.ts';
import { registerPackageRoutes } from './packages.ts';
import { registerRepositoryRoutes } from './repositories.ts';
import { registerRetrievalRoutes } from './retrieval.ts';
import { registerSourceRoutes } from './source.ts';

/** Registers every API route; handlers parse input, call a service and let errors reach the shared handler. */
export function registerRoutes(app: FastifyInstance, context: RouteContext) {
  registerRepositoryRoutes(app, context);
  registerMergeRoutes(app, context);
  registerRetrievalRoutes(app, context);
  registerSourceRoutes(app, context);
  registerPackageRoutes(app, context);
  registerChatRoutes(app, context);
}
