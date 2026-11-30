import type { FastifyInstance } from 'fastify';
import type { DeveloperApiKeyService } from '../developer/index.js';

declare module 'fastify' {
  interface FastifyInstance { developerApiKeys: DeveloperApiKeyService; }
}

export async function registerDeveloperApiKeysPlugin(app: FastifyInstance, service: DeveloperApiKeyService): Promise<void> {
  app.decorate('developerApiKeys', service);
  app.addHook('onClose', async () => service.shutdown());
}
