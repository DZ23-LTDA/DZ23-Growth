import type { CredentialsService } from '../auth/index.js';
import type { FastifyInstance } from 'fastify';

declare module 'fastify' {
  interface FastifyInstance {
    credentials: CredentialsService;
  }
}

export async function registerCredentialsPlugin(
  app: FastifyInstance,
  credentials: CredentialsService,
): Promise<void> {
  app.decorate('credentials', credentials);
}
