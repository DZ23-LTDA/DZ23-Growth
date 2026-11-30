import type { ConfigService } from '../config/config.service.js';
import type { FastifyInstance } from 'fastify';

declare module 'fastify' {
  interface FastifyInstance {
    config: ConfigService;
  }
}

export async function registerConfigPlugin(app: FastifyInstance, config: ConfigService): Promise<void> {
  app.decorate('config', config);
}
