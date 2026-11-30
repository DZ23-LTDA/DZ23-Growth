import { AssetService, DrizzleAssetRepository, InMemoryAssetRepository } from '../assets/index.js';
import { planStorageQuota } from '../billing/index.js';
import type { ConfigService } from '../config/config.service.js';
import type { FastifyInstance } from 'fastify';

declare module 'fastify' { interface FastifyInstance { assets: AssetService; } }

export async function registerAssetsPlugin(app: FastifyInstance, config: ConfigService): Promise<void> {
  const repository = config.get('NODE_ENV') === 'test' ? new InMemoryAssetRepository() : new DrizzleAssetRepository(app.database);
  const service = new AssetService(repository, app.storage);
  if (app.hasDecorator('billing')) service.storageQuota = planStorageQuota(app.billing.limits);
  service.logger = app.log; // F0-D6e: falha na limpeza da cota fica registrada
  app.decorate('assets', service);
}
