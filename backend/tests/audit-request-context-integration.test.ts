import { describe, expect, it, vi } from 'vitest';

import {
  InMemoryStorageAuditRepository,
  InternalUploadUseCase,
} from '../api/src/storage/index.js';
import {
  FakeEmbeddingProvider,
  InMemoryAiMemoryAuditRepository,
  IndexMemoryDocumentUseCase,
  QdrantMemoryService,
  SearchMemoryUseCase,
} from '../api/src/ai/memory/index.js';
import {
  InMemorySofiaForgetAuditRepository,
  RequestSofiaForgetUseCase,
} from '../api/src/ai/sofia/index.js';
import { ConfigService } from '../api/src/config/config.service.js';
import { validEnv } from './helpers/env.js';
import { authorizedForgetRequest } from './helpers/sofia-forget.js';

import type { StorageService } from '../api/src/storage/index.js';
import type {
  AiMemoryDocument,
  AiMemorySearchResult,
  CreateCollectionInput,
  QdrantAdapterHealth,
  QdrantClientAdapter,
  SearchInput,
} from '../api/src/ai/memory/index.js';
import type { AuditRequestContext } from '../api/src/security/index.js';

const auditContext = {
  requestId: 'req-audit-1',
  authenticated: true,
  actorId: 'actor-1',
  actorRole: 'tenant_owner',
  tenantId: 'tenant_1',
  companyId: 'company-1',
  ip: '127.0.0.1',
  userAgent: 'Vitest Audit Agent',
  routeMethod: 'POST',
  routePath: '/internal/audit-test',
  headers: {
    authorization: 'Bearer should-not-persist',
    cookie: 'session=should-not-persist',
  },
} as AuditRequestContext & { headers: Record<string, string> };

function createStorageMock(): StorageService {
  return {
    putObject: vi.fn(async () => undefined),
    getConfig: vi.fn(() => ({
      provider: 'minio',
      internalUrl: 'http://minio-dz23:9000',
      endpoint: 'http://minio-dz23:9000',
      bucket: 'dz23-storage',
      accessKey: 'placeholder-minio-access-key',
      secretKey: 'placeholder-minio-secret-key',
      region: 'us-east-1',
      useSsl: false,
      signedUrlTtlSeconds: 900,
    })),
  } as unknown as StorageService;
}

class FakeQdrantAdapter implements QdrantClientAdapter {
  readonly collections = new Set<string>();
  readonly upsertDocument = vi.fn(async (_collectionName: string, _document: AiMemoryDocument) => undefined);
  readonly createCollection = vi.fn(async (input: CreateCollectionInput) => {
    this.collections.add(input.collectionName);
  });
  readonly search = vi.fn(async (_input: SearchInput): Promise<AiMemorySearchResult[]> => [
    {
      id: 'memory-1',
      score: 0.95,
      content: 'safe content',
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

function memory(adapter = new FakeQdrantAdapter()): QdrantMemoryService {
  return new QdrantMemoryService(ConfigService.fromEnv(validEnv({
    QDRANT_VECTOR_SIZE: '8',
    AI_MEMORY_SCORE_THRESHOLD: '0.7',
  })), adapter);
}

describe('AuditRequestContext integration', () => {
  it('stores safe request context fields in storage audit events', async () => {
    const audit = new InMemoryStorageAuditRepository();
    const useCase = new InternalUploadUseCase(createStorageMock(), undefined, audit);
    const buffer = Buffer.from('%PDF-1.7\ndocument\n%%EOF');

    const result = await useCase.execute({
      tenantId: 'tenant_1',
      companyId: 'company-1',
      module: 'contracts',
      filename: 'contract.pdf',
      mimeType: 'application/pdf',
      sizeBytes: buffer.byteLength,
      buffer,
      auditContext,
    });

    expect(result.success).toBe(true);
    const events = await audit.listByTenant('tenant_1');
    expect(events[0]?.payload).toMatchObject({
      requestId: 'req-audit-1',
      actorId: 'actor-1',
      actorRole: 'tenant_owner',
      ip: '127.0.0.1',
      userAgent: 'Vitest Audit Agent',
    });
    expect(JSON.stringify(events)).not.toContain('should-not-persist');
    expect(JSON.stringify(events)).not.toContain('authorization');
    expect(JSON.stringify(events)).not.toContain('cookie');
  });

  it('keeps storage audit compatible when auditContext is absent', async () => {
    const audit = new InMemoryStorageAuditRepository();
    const useCase = new InternalUploadUseCase(createStorageMock(), undefined, audit);
    const buffer = Buffer.from('%PDF-1.7\ndocument\n%%EOF');

    await useCase.execute({
      tenantId: 'tenant_1',
      companyId: 'company-1',
      module: 'contracts',
      filename: 'contract.pdf',
      mimeType: 'application/pdf',
      sizeBytes: buffer.byteLength,
      buffer,
    });

    const events = await audit.listByTenant('tenant_1');
    expect(events[0]?.payload.requestId).toBeUndefined();
    expect(events[0]?.payload.actorRole).toBeUndefined();
  });

  it('stores safe request context fields in AI memory index and search audit events', async () => {
    const audit = new InMemoryAiMemoryAuditRepository();
    const qdrantMemory = memory();
    const embeddings = new FakeEmbeddingProvider(8);

    await new IndexMemoryDocumentUseCase(qdrantMemory, embeddings, audit).execute({
      tenantId: 'tenant_1',
      module: 'support',
      content: 'safe support content',
      auditContext,
      id: 'memory-1',
    });
    await new SearchMemoryUseCase(qdrantMemory, embeddings, audit).execute({
      tenantId: 'tenant_1',
      module: 'support',
      query: 'safe query',
      auditContext,
    });

    const events = await audit.listByTenant('tenant_1');
    expect(events[0]?.payload).toMatchObject({
      companyId: 'company-1',
      userId: 'actor-1',
      requestId: 'req-audit-1',
      actorRole: 'tenant_owner',
      ip: '127.0.0.1',
      userAgent: 'Vitest Audit Agent',
    });
    expect(events.find((event) => event.action === 'memory_search_requested')?.payload).toMatchObject({
      userId: 'actor-1',
      requestId: 'req-audit-1',
      actorRole: 'tenant_owner',
    });
    expect(JSON.stringify(events)).not.toContain('should-not-persist');
  });

  it('stores safe request context fields in Sofia forget audit events', async () => {
    const audit = new InMemorySofiaForgetAuditRepository();
    const useCase = new RequestSofiaForgetUseCase(audit);

    const result = await useCase.execute(authorizedForgetRequest({
      auditContext,
      authorization: {
        userId: 'actor-1',
        tenantId: 'tenant_1',
        companyId: 'company-1',
        role: 'tenant_owner',
        permissions: ['sofia:forget:memory_document'],
      },
    }));

    expect(result.success).toBe(true);
    const events = await audit.listByTenant('tenant_1');
    expect(events[0]?.payload).toMatchObject({
      requestId: 'req-audit-1',
      requestedBy: 'actor-1',
      actorRole: 'tenant_owner',
      ip: '127.0.0.1',
      userAgent: 'Vitest Audit Agent',
    });
    expect(JSON.stringify(events)).not.toContain('should-not-persist');
  });
});
