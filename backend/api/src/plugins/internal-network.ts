import { InternalNetworkPolicy } from '../security/index.js';

import type { FastifyInstance } from 'fastify';
import type { ConfigService } from '../config/config.service.js';
import type { InternalNetworkSource } from '../security/index.js';

declare module 'fastify' {
  interface FastifyInstance {
    internalNetworkPolicy: InternalNetworkPolicy;
  }

  interface FastifyRequest {
    internalNetworkSource: InternalNetworkSource | undefined;
  }
}

export async function registerInternalNetworkPlugin(
  app: FastifyInstance,
  config: ConfigService,
): Promise<void> {
  app.decorate('internalNetworkPolicy', InternalNetworkPolicy.fromConfig(config));
  app.decorateRequest('internalNetworkSource', undefined);
}
