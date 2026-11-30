import type { SessionsService } from '../auth/index.js';
import type { FastifyInstance } from 'fastify';

declare module 'fastify' {
  interface FastifyInstance {
    sessions: SessionsService;
  }
}

export async function registerSessionsPlugin(
  app: FastifyInstance,
  sessions: SessionsService,
): Promise<void> {
  app.decorate('sessions', sessions);
}
