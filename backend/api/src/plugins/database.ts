import type { DatabaseService } from '../database/index.js';
import type { FastifyInstance } from 'fastify';

declare module 'fastify' {
  interface FastifyInstance {
    database: DatabaseService;
  }
}

export async function registerDatabasePlugin(app: FastifyInstance, database: DatabaseService): Promise<void> {
  app.decorate('database', database);
}
