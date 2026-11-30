import { DisconnectedQdrantClientAdapter } from './qdrant-client.adapter.js';
import { createQdrantMemoryConfig } from './qdrant.config.js';
import { QdrantHttpClientAdapter } from './qdrant-http-client.adapter.js';
import { QdrantMemoryService } from './qdrant-memory.service.js';

import type { ConfigService } from '../../../config/config.service.js';
import type { QdrantClientAdapter } from './qdrant-client.adapter.js';
import type { AiMemoryHealthStatus } from './qdrant-memory.service.js';

export type QdrantMemoryServiceFactoryOptions = {
  adapter?: QdrantClientAdapter;
  fetchFn?: typeof fetch;
};

export function createQdrantMemoryService(
  config: ConfigService,
  options: QdrantMemoryServiceFactoryOptions = {},
): QdrantMemoryService {
  if (options.adapter) {
    return new QdrantMemoryService(config, options.adapter, 'custom');
  }

  const result = createQdrantRuntimeAdapter(config, options.fetchFn);

  return new QdrantMemoryService(config, result.adapter, result.adapterType);
}

export function createQdrantRuntimeAdapter(
  config: ConfigService,
  fetchFn?: typeof fetch,
): { adapter: QdrantClientAdapter; adapterType: AiMemoryHealthStatus['adapter'] } {
  const memoryConfig = createQdrantMemoryConfig(config.env);

  if (!memoryConfig.enabled) {
    return {
      adapter: new DisconnectedQdrantClientAdapter(),
      adapterType: 'disconnected',
    };
  }

  if (config.env.NODE_ENV !== 'production' && !fetchFn) {
    return {
      adapter: new DisconnectedQdrantClientAdapter(),
      adapterType: 'disconnected',
    };
  }

  return {
    adapter: new QdrantHttpClientAdapter(memoryConfig, fetchFn ?? fetch),
    adapterType: 'http',
  };
}
