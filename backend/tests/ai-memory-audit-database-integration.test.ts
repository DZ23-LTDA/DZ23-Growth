import { describe, expect, it, vi } from 'vitest';

import {
  AiMemoryAuditRepositoryFactory,
  AiMemoryAuditRepositoryUnavailableError,
  AiMemoryAuditService,
  FakeEmbeddingProvider,
  InMemoryAiMemoryAuditRepository,
  IndexMemoryDocumentUseCase,
  QdrantMemoryService,
  SearchMemoryUseCase,
} from '../api/src/ai/memory/index.js';
import { ConfigService } from '../api/src/config/config.service.js';
import { buildTestApp } from './helpers/app.js';
import { validEnv } from './helpers/env.js';

import type {
  AiMemoryAuditPersistenceClient,
  AiMemoryAuditPersistenceRow,
  AiMemoryDocument,
  AiMemorySearchResult,
  CreateCollectionInput,
  QdrantAdapterHealth,
  QdrantClientAdapter,
  SearchInput,
} from '../api/src/ai/memory/index.js';
import type { DatabaseHealthStatus, DatabaseService } from '../api/src/database/index.js';

function fakeDatabase(status: DatabaseHealthStatus['status']): DatabaseService {
  return {
    health: vi.fn(async () => ({
      status,
      uptime: 1,
      latencyMs: status === 'connected' ? 1 : null,
      checkedAt: new Date().toISOString(),
      pool: {
        configuredMin: 0,
        configuredMax: 1,
        poolSize: 0,
        activeConnections: 0,
        idleConnections: 0,
        waitingConnections: 0,
      },
    })),
    getClient: vi.fn(),
  } as unknown as DatabaseService;
}

function fakePersistenceClient(): AiMemoryAuditPersistenceClient {
  const rows: AiMemoryAuditPersistenceRow[] = [];

  return {
    async insert(row) {
      rows.push(row);
    },
    async findByTenant(tenantId) {
      return rows.filter((row) => row.tenantId === tenantId);
    },
    async findByMemoryDocumentId(tenantId, memoryDocumentId) {
      return rows.filter((row) => row.tenantId === tenantId && row.memoryDocumentId === memoryDocumentId);
    },
    async findBySourceObjectKey(tenantId, sourceObjectKey) {
      return rows.filter((row) => row.tenantId === tenantId && row.sourceObjectKey === sourceObjectKey);
    },
  };
}

class FakeQdrantAdapter implements QdrantClientAdapter {
  readonly collections = new Set<string>();
  readonly documents: AiMemoryDocument[] = [];
  readonly createCollection = vi.fn(async (input: CreateCollectionInput) => {
    this.collections.add(input.collectionName);
  });
  readonly upsertDocument = vi.fn(async (_collectionName: string, document: AiMemoryDocument) => {
    this.documents.push(document);
  });
  readonly deleteDocument = vi.fn(async () => undefined);
  readonly search = vi.fn(async (_input: SearchInput): Promise<AiMemorySearchResult[]> => [
    {
      id: 'memory-1',
      score: 0.95,
      content: 'Sofia support memory',
      metadata: { source: 'test' },
    },
  ]);
  readonly shutdown = vi.fn(async () => undefined);

  async health(): Promise<QdrantAdapterHealth> {
    return {
      status: 'connected',
      provider: 'qdrant',
      checkedAt: new Date().toISOString(),
    };
  }

  async collectionExists(collectionName: string): Promise<boolean> {
    return this.collections.has(collectionName);
  }
}

function createMemory(): QdrantMemoryService {
  return new QdrantMemoryService(ConfigService.fromEnv(validEnv({
    QDRANT_VECTOR_SIZE: '8',
    AI_MEMORY_SCORE_THRESHOLD: '0.7',
  })), new FakeQdrantAdapter());
}

describe('AI Memory Audit Database Integration', () => {
  it('factory uses Drizzle repository when database is connected', async () => {
    const config = ConfigService.fromEnv(validEnv());
    const factory = new AiMemoryAuditRepositoryFactory(config, fakeDatabase('connected'), {
      persistenceClient: fakePersistenceClient(),
    });
    const result = await factory.create();

    expect(result.health).toMatchObject({
      status: 'connected',
      repository: 'drizzle',
      databaseStatus: 'connected',
    });
  });

  it('factory uses in-memory fallback when database is disconnected in test', async () => {
    const config = ConfigService.fromEnv(validEnv({ NODE_ENV: 'test' }));
    const factory = new AiMemoryAuditRepositoryFactory(config, fakeDatabase('disconnected'));
    const result = await factory.create();

    expect(result.repository).toBeInstanceOf(InMemoryAiMemoryAuditRepository);
    expect(result.health).toMatchObject({
      status: 'fallback',
      repository: 'in-memory',
      databaseStatus: 'disconnected',
    });
  });

  it('factory uses in-memory fallback when database is disconnected in development', async () => {
    const config = ConfigService.fromEnv(validEnv({ NODE_ENV: 'development' }));
    const factory = new AiMemoryAuditRepositoryFactory(config, fakeDatabase('disconnected'));
    const result = await factory.create();

    expect(result.repository).toBeInstanceOf(InMemoryAiMemoryAuditRepository);
    expect(result.health.status).toBe('fallback');
  });

  it('factory reports unavailable in production when database is disconnected', async () => {
    const config = ConfigService.fromEnv(validEnv({ NODE_ENV: 'production' }));
    const factory = new AiMemoryAuditRepositoryFactory(config, fakeDatabase('disconnected'));
    const result = await factory.create();

    expect(result.health).toMatchObject({
      status: 'unavailable',
      repository: 'unavailable',
      databaseStatus: 'disconnected',
      error: 'AI_MEMORY_AUDIT_UNAVAILABLE',
    });
    await expect(result.repository.listByTenant('tenant_1')).rejects.toBeInstanceOf(
      AiMemoryAuditRepositoryUnavailableError,
    );
  });

  it('index use case works with repository injected from factory', async () => {
    const config = ConfigService.fromEnv(validEnv());
    const service = new AiMemoryAuditService(new AiMemoryAuditRepositoryFactory(config, fakeDatabase('disconnected')));
    const repository = await service.getRepository();
    const useCase = new IndexMemoryDocumentUseCase(createMemory(), new FakeEmbeddingProvider(8), repository);

    await useCase.execute({
      tenantId: 'tenant_1',
      module: 'documents',
      content: 'Document memory',
      metadata: { sourceObjectKey: 'tenants/tenant_1/docs/doc.pdf' },
      id: 'memory-1',
    });

    const events = await repository.listByTenant('tenant_1');
    expect(events.map((event) => event.action)).toEqual([
      'memory_index_requested',
      'memory_index_allowed',
      'memory_index_stored',
    ]);
  });

  it('search use case works with repository injected from factory', async () => {
    const config = ConfigService.fromEnv(validEnv());
    const service = new AiMemoryAuditService(new AiMemoryAuditRepositoryFactory(config, fakeDatabase('disconnected')));
    const repository = await service.getRepository();
    const useCase = new SearchMemoryUseCase(createMemory(), new FakeEmbeddingProvider(8), repository);

    await useCase.execute({
      tenantId: 'tenant_1',
      module: 'support',
      query: 'cliente@example.com precisa de suporte',
    });

    const events = await repository.listByTenant('tenant_1');
    expect(events.map((event) => event.action)).toEqual([
      'memory_search_requested',
      'memory_search_completed',
    ]);
    expect(JSON.stringify(events)).not.toContain('cliente@example.com');
  });

  it('audit unavailable error does not leak secrets', () => {
    const error = new AiMemoryAuditRepositoryUnavailableError('AI memory audit repository is unavailable.');
    const serialized = JSON.stringify(error);

    expect(serialized).not.toContain('placeholder-qdrant-api-key');
    expect(serialized).not.toContain('token');
    expect(error.code).toBe('AI_MEMORY_AUDIT_UNAVAILABLE');
  });

  it('readiness includes aiMemoryAudit and does not fail when database is disconnected', async () => {
    const context = await buildTestApp();
    const response = await context.app.inject({ method: 'GET', url: '/api/internal/ready', headers: { 'x-internal-service-token': 'dz23-test-internal-token-7fcd6a9e4b218530' } });
    const body = response.json();

    expect(response.statusCode).toBe(200);
    expect(body.data.database.status).toBe('disconnected');
    expect(body.data.aiMemoryAudit).toMatchObject({
      status: 'fallback',
      repository: 'in-memory',
      databaseStatus: 'disconnected',
    });

    await context.close();
  });
});
