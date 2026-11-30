import { describe, expect, it, vi } from 'vitest';

import {
  AiMemoryAuditUnavailableError,
  DrizzleAiMemoryAuditRepository,
  FakeEmbeddingProvider,
  IndexMemoryDocumentUseCase,
  QdrantMemoryService,
  SearchMemoryUseCase,
} from '../api/src/ai/memory/index.js';
import { ConfigService } from '../api/src/config/config.service.js';
import { validEnv } from './helpers/env.js';
import { createTenantContext } from '../api/src/tenant/index.js';

import type {
  AiMemoryAuditEvent,
  AiMemoryAuditPersistenceClient,
  AiMemoryAuditPersistenceRow,
  AiMemoryDocument,
  AiMemorySearchResult,
  CreateCollectionInput,
  QdrantAdapterHealth,
  QdrantClientAdapter,
  SearchInput,
} from '../api/src/ai/memory/index.js';

class FakeAiMemoryAuditPersistenceClient implements AiMemoryAuditPersistenceClient {
  readonly rows: AiMemoryAuditPersistenceRow[] = [];

  constructor(private readonly fail = false) {}

  async insert(row: AiMemoryAuditPersistenceRow): Promise<void> {
    if (this.fail) {
      throw new Error('database unavailable');
    }

    this.rows.push(row);
  }

  async findByTenant(tenantId: string): Promise<AiMemoryAuditPersistenceRow[]> {
    if (this.fail) {
      throw new Error('database unavailable');
    }

    return this.rows.filter((row) => row.tenantId === tenantId);
  }

  async findByMemoryDocumentId(tenantId: string, memoryDocumentId: string): Promise<AiMemoryAuditPersistenceRow[]> {
    if (this.fail) {
      throw new Error('database unavailable');
    }

    return this.rows.filter((row) => row.tenantId === tenantId && row.memoryDocumentId === memoryDocumentId);
  }

  async findBySourceObjectKey(tenantId: string, sourceObjectKey: string): Promise<AiMemoryAuditPersistenceRow[]> {
    if (this.fail) {
      throw new Error('database unavailable');
    }

    return this.rows.filter((row) => row.tenantId === tenantId && row.sourceObjectKey === sourceObjectKey);
  }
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
  readonly search = vi.fn(async (_input: SearchInput): Promise<AiMemorySearchResult[]> => [
    {
      id: 'memory-1',
      score: 0.95,
      content: 'Atendimento com email cliente@example.com',
      metadata: { source: 'test' },
    },
  ]);
  readonly deleteDocument = vi.fn(async () => undefined);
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

function createMemory(adapter = new FakeQdrantAdapter()): QdrantMemoryService {
  return new QdrantMemoryService(ConfigService.fromEnv(validEnv({
    QDRANT_VECTOR_SIZE: '8',
    AI_MEMORY_SCORE_THRESHOLD: '0.7',
  })), adapter);
}

function createEvent(overrides: Partial<AiMemoryAuditEvent> = {}): AiMemoryAuditEvent {
  return {
    id: '123e4567-e89b-12d3-a456-426614174001',
    action: 'memory_index_stored',
    status: 'success',
    occurredAt: '2026-07-01T20:00:00.000Z',
    payload: {
      tenantId: 'tenant_1',
      companyId: 'company-1',
      userId: 'user-1',
      requestId: 'request-1',
      module: 'documents',
      allowedModule: 'documents',
      sensitivity: 'internal',
      collectionName: 'dz23_tenant_1_documents',
      memoryDocumentId: 'memory-1',
      sourceObjectKey: 'tenants/tenant_1/docs/doc.pdf',
      metadataKeys: ['sourceObjectKey'],
    },
    ...overrides,
  };
}

describe('DrizzleAiMemoryAuditRepository', () => {
  it('records AI memory audit events as persistence rows', async () => {
    const client = new FakeAiMemoryAuditPersistenceClient();
    const repository = new DrizzleAiMemoryAuditRepository(client);

    await repository.record(createEvent());

    expect(client.rows).toHaveLength(1);
    expect(client.rows[0]).toMatchObject({
      tenantId: 'tenant_1',
      companyId: 'company-1',
      userId: 'user-1',
      requestId: 'request-1',
      action: 'memory_index_stored',
      status: 'success',
      module: 'documents',
      sensitivity: 'internal',
      collectionName: 'dz23_tenant_1_documents',
      memoryDocumentId: 'memory-1',
      sourceObjectKey: 'tenants/tenant_1/docs/doc.pdf',
      metadataKeys: ['sourceObjectKey'],
    });
  });

  it('lists events by tenant, memory document id and source object key', async () => {
    const client = new FakeAiMemoryAuditPersistenceClient();
    const repository = new DrizzleAiMemoryAuditRepository(client);

    await repository.record(createEvent());
    await repository.record(createEvent({
      id: '223e4567-e89b-12d3-a456-426614174001',
      payload: {
        ...createEvent().payload,
        tenantId: 'tenant_2',
        memoryDocumentId: 'memory-2',
        sourceObjectKey: 'tenants/tenant_2/docs/doc.pdf',
      },
    }));

    expect(await repository.listByTenant('tenant_1')).toHaveLength(1);
    const tenantOne = createTenantContext({ identity: { tenantId: 'tenant_1', companyId: 'company-1' }, scope: 'company', source: 'request_context', policy: { allowedCompanyIds: ['company-1'] } });
    const tenantTwo = createTenantContext({ identity: { tenantId: 'tenant_2', companyId: 'company-1' }, scope: 'company', source: 'request_context', policy: { allowedCompanyIds: ['company-1'] } });
    expect(await repository.listByMemoryDocumentId(tenantTwo, 'memory-2')).toHaveLength(1);
    expect(await repository.listByMemoryDocumentId(tenantOne, 'memory-2')).toHaveLength(0);
    expect(await repository.listBySourceObjectKey(tenantOne, 'tenants/tenant_1/docs/doc.pdf')).toHaveLength(1);
  });

  it('persists redacted data without raw content, raw query, metadata values or vectors', async () => {
    const client = new FakeAiMemoryAuditPersistenceClient();
    const repository = new DrizzleAiMemoryAuditRepository(client);

    await repository.record(createEvent({
      action: 'memory_search_completed',
      payload: {
        ...createEvent().payload,
        module: 'support',
        allowedModule: 'support',
        contentPreview: 'email pessoa@example.com telefone 11999998888',
        queryHash: '0123456789abcdef',
        resultCount: 1,
        topK: 5,
        scoreThreshold: 0.7,
        metadataKeys: ['token'],
        reason: 'failed token=hidden-value',
      },
    }));

    const serialized = JSON.stringify(client.rows);

    expect(client.rows[0]?.queryHash).toBe('0123456789abcdef');
    expect(serialized).toContain('token');
    expect(serialized).not.toContain('pessoa@example.com');
    expect(serialized).not.toContain('11999998888');
    expect(serialized).not.toContain('hidden-value');
    expect(serialized).not.toContain('contentPreview');
    expect(serialized).not.toContain('vector');
  });

  it('normalizes database errors', async () => {
    const repository = new DrizzleAiMemoryAuditRepository(new FakeAiMemoryAuditPersistenceClient(true));

    await expect(repository.record(createEvent())).rejects.toBeInstanceOf(AiMemoryAuditUnavailableError);
    await expect(repository.record(createEvent())).rejects.toMatchObject({
      code: 'AI_MEMORY_AUDIT_UNAVAILABLE',
      message: 'AI memory audit persistence is unavailable.',
    });
  });

  it('works with IndexMemoryDocumentUseCase through AiMemoryAuditRepository port', async () => {
    const client = new FakeAiMemoryAuditPersistenceClient();
    const repository = new DrizzleAiMemoryAuditRepository(client);
    const useCase = new IndexMemoryDocumentUseCase(createMemory(), new FakeEmbeddingProvider(8), repository);

    await useCase.execute({
      tenantId: 'tenant_1',
      companyId: 'company-1',
      module: 'documents',
      content: 'Documento tecnico',
      metadata: { sourceObjectKey: 'tenants/tenant_1/docs/doc.pdf' },
      id: 'memory-1',
    });

    expect(client.rows.map((row) => row.action)).toEqual([
      'memory_index_requested',
      'memory_index_allowed',
      'memory_index_stored',
    ]);
    expect(client.rows[2]).toMatchObject({
      memoryDocumentId: 'memory-1',
      sourceObjectKey: 'tenants/tenant_1/docs/doc.pdf',
    });
  });

  it('works with SearchMemoryUseCase through AiMemoryAuditRepository port without raw query persistence', async () => {
    const client = new FakeAiMemoryAuditPersistenceClient();
    const repository = new DrizzleAiMemoryAuditRepository(client);
    const useCase = new SearchMemoryUseCase(createMemory(), new FakeEmbeddingProvider(8), repository);

    await useCase.execute({
      tenantId: 'tenant_1',
      module: 'support',
      query: 'cliente@example.com precisa de suporte',
      topK: 3,
    });

    expect(client.rows.map((row) => row.action)).toEqual([
      'memory_search_requested',
      'memory_search_completed',
    ]);
    expect(client.rows[0]?.queryHash).toMatch(/^[a-f0-9]{64}$/u);
    expect(JSON.stringify(client.rows)).not.toContain('cliente@example.com');
  });
});
