import type { StorageAuditService, StorageService } from '../storage/index.js';
import type { FastifyInstance } from 'fastify';

declare module 'fastify' {
  interface FastifyInstance {
    storage: StorageService;
    storageAudit: StorageAuditService;
  }
}

export async function registerStoragePlugin(
  app: FastifyInstance,
  storage: StorageService,
  storageAudit: StorageAuditService,
): Promise<void> {
  app.decorate('storage', storage);
  app.decorate('storageAudit', storageAudit);
}
