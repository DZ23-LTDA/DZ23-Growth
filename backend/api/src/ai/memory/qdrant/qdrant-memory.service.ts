import { createQdrantMemoryConfig } from './qdrant.config.js';
import { DisconnectedQdrantClientAdapter } from './qdrant-client.adapter.js';
import { buildAiMemoryCollectionName } from '../policies/collection-policy.js';

import type { ConfigService } from '../../../config/config.service.js';
import type {
  AiMemoryDocument,
  AiMemorySearchResult,
  AiMemoryVector,
} from '../documents/ai-memory.types.js';
import type { QdrantMemoryConfig } from './qdrant.config.js';
import type { QdrantAdapterHealth, QdrantClientAdapter } from './qdrant-client.adapter.js';

export type AiMemoryHealthStatus = {
  status: 'connected' | 'disconnected' | 'disabled';
  provider: 'qdrant';
  qdrantStatus: 'connected' | 'disconnected' | 'disabled';
  adapter: 'http' | 'disconnected' | 'custom';
  enabled: boolean;
  checkedAt: string;
  error?: string;
};

export class QdrantMemoryService {
  private readonly config: QdrantMemoryConfig;

  constructor(
    config: ConfigService,
    private readonly adapter: QdrantClientAdapter = new DisconnectedQdrantClientAdapter(),
    private readonly adapterType: AiMemoryHealthStatus['adapter'] = adapter instanceof DisconnectedQdrantClientAdapter
      ? 'disconnected'
      : 'custom',
  ) {
    this.config = createQdrantMemoryConfig(config.env);
  }

  async health(): Promise<AiMemoryHealthStatus> {
    if (!this.config.enabled) {
      return {
        status: 'disabled',
        provider: 'qdrant',
        qdrantStatus: 'disabled',
        adapter: this.adapterType,
        enabled: false,
        checkedAt: new Date().toISOString(),
      };
    }

    const health = await this.safeAdapterHealth();

    return {
      status: health.status,
      provider: 'qdrant',
      qdrantStatus: health.status,
      adapter: this.adapterType,
      enabled: true,
      checkedAt: health.checkedAt,
      ...(health.error ? { error: health.error } : {}),
    };
  }

  async collectionExists(tenantId: string, module: string): Promise<boolean> {
    return this.adapter.collectionExists(this.collectionName(tenantId, module));
  }

  async createCollection(tenantId: string, module: string): Promise<void> {
    await this.adapter.createCollection({
      collectionName: this.collectionName(tenantId, module),
      vectorSize: this.config.vectorSize,
      distance: this.config.distance,
    });
  }

  async upsertDocument(document: AiMemoryDocument): Promise<void> {
    await this.adapter.upsertDocument(this.collectionName(document.tenantId, document.module), document);
  }

  async deleteDocument(tenantId: string, module: string, documentId: string): Promise<void> {
    await this.adapter.deleteDocument(this.collectionName(tenantId, module), documentId);
  }

  async search(tenantId: string, module: string, vector: AiMemoryVector, topK = this.config.defaultTopK): Promise<AiMemorySearchResult[]> {
    return this.adapter.search({
      collectionName: this.collectionName(tenantId, module),
      vector,
      topK,
    });
  }

  async shutdown(): Promise<void> {
    await this.adapter.shutdown();
  }

  getConfig(): QdrantMemoryConfig {
    return this.config;
  }

  collectionName(tenantId: string, module: string): string {
    return buildAiMemoryCollectionName(this.config.collectionPrefix, tenantId, module).name;
  }

  private async safeAdapterHealth(): Promise<QdrantAdapterHealth> {
    try {
      return await this.adapter.health();
    } catch {
      return {
        status: 'disconnected',
        provider: 'qdrant',
        checkedAt: new Date().toISOString(),
        error: 'Qdrant health check failed.',
      };
    }
  }
}
