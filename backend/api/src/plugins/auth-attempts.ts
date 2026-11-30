import type { AuthAttemptsService } from '../auth/index.js';
import type { FastifyInstance } from 'fastify';

declare module 'fastify' {
  interface FastifyInstance {
    authAttempts: AuthAttemptsService;
  }
}

export async function registerAuthAttemptsPlugin(
  app: FastifyInstance,
  authAttempts: AuthAttemptsService,
): Promise<void> {
  app.decorate('authAttempts', authAttempts);
}
