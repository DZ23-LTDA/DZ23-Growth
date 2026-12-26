import { createHash } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';

import {
  FakeEmbeddingProvider,
  InMemoryAiMemoryAuditRepository,
  QdrantMemoryService,
  memoryOwner,
} from '../api/src/ai/memory/index.js';
import {
  InMemorySofiaForgetAuditRepository,
  InMemorySofiaForgetIdempotencyRepository,
  RequestSofiaForgetUseCase,
  SofiaMemoryEngine,
} from '../api/src/ai/sofia/index.js';
import {
  InMemoryStorageAuditRepository,
  InternalUploadUseCase,
} from '../api/src/storage/index.js';
import { ConfigService } from '../api/src/config/config.service.js';
import { createTenantContext } from '../api/src/tenant/index.js';
import { validEnv } from './helpers/env.js';
import { authorizedForgetRequest } from './helpers/sofia-forget.js';

import type {
  AiMemoryAuditService,
  AiMemoryDocument,
  AiMemorySearchResult,
  CreateCollectionInput,
  QdrantAdapterHealth,
  QdrantClientAdapter,
  SearchInput,
} from '../api/src/ai/memory/index.js';
import type { StorageService } from '../api/src/storage/index.js';

class RuntimeQdrantAdapter implements QdrantClientAdapter {
  readonly collections = new Set<string>();
  readonly documents: AiMemoryDocument[] = [];
  readonly searches: SearchInput[] = [];
  readonly createCollection = vi.fn(async (input: CreateCollectionInput) => {
    this.collections.add(input.collectionName);
  });
  readonly upsertDocument = vi.fn(async (_collectionName: string, document: AiMemoryDocument) => {
    this.documents.push(document);
  });
  readonly deleteDocument = vi.fn(async () => undefined);
  readonly shutdown = vi.fn(async () => undefined);

  constructor(private readonly results: AiMemorySearchResult[] = []) {}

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

  async search(input: SearchInput): Promise<AiMemorySearchResult[]> {
    this.searches.push(input);

    return this.results;
  }
}

function tenantContext(tenantId = 'tenant_ctx', companyId = 'company_ctx') {
  return createTenantContext({
    identity: { tenantId, companyId },
    scope: 'company',
    source: 'request_context',
    policy: { allowedCompanyIds: [companyId] },
  });
}

function storageMock(): StorageService {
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

function memory(adapter: QdrantClientAdapter = new RuntimeQdrantAdapter()): QdrantMemoryService {
  return new QdrantMemoryService(ConfigService.fromEnv(validEnv({
    QDRANT_VECTOR_SIZE: '8',
    AI_MEMORY_DEFAULT_TOP_K: '5',
    AI_MEMORY_SCORE_THRESHOLD: '0.5',
  })), adapter);
}

function auditService(repository = new InMemoryAiMemoryAuditRepository()): AiMemoryAuditService {
  return {
    getRepository: vi.fn(async () => repository),
    health: vi.fn(async () => ({
      status: 'fallback',
      repository: 'in-memory',
      databaseStatus: 'disconnected',
      checkedAt: new Date().toISOString(),
    })),
    shutdown: vi.fn(async () => undefined),
  } as unknown as AiMemoryAuditService;
}

describe('Tenant runtime enforcement', () => {
  it('storage rejects tenantId that diverges from TenantContext', async () => {
    const useCase = new InternalUploadUseCase(storageMock());

    await expect(useCase.execute({
      tenantId: 'tenant_input',
      companyId: 'company_ctx',
      tenantContext: tenantContext(),
      module: 'documents',
      filename: 'report.pdf',
      mimeType: 'application/pdf',
      sizeBytes: Buffer.byteLength('%PDF-1.7\ndocument\n%%EOF'),
      buffer: Buffer.from('%PDF-1.7\ndocument\n%%EOF'),
    })).rejects.toThrow(/TenantContext/u);
  });

  it('storage uses tenant and company from TenantContext for object keys and audit', async () => {
    const audit = new InMemoryStorageAuditRepository();
    const useCase = new InternalUploadUseCase(storageMock(), undefined, audit);
    const buffer = Buffer.from('%PDF-1.7\ndocument\n%%EOF');
    const result = await useCase.execute({
      tenantId: 'tenant_ctx',
      companyId: 'company_ctx',
      tenantContext: tenantContext(),
      module: 'documents',
      filename: 'Relatorio.pdf',
      mimeType: 'application/pdf',
      sizeBytes: buffer.byteLength,
      buffer,
    });

    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.objectKey).toContain('tenants/tenant_ctx/companies/company_ctx/documents/');
      expect(result.auditPayload).toMatchObject({
        tenantId: 'tenant_ctx',
        companyId: 'company_ctx',
        sha256: createHash('sha256').update(buffer).digest('hex'),
      });
    }
    await expect(audit.listByTenant(tenantContext(), 'tenant_ctx')).resolves.toHaveLength(3);
  });

  it('AI memory index rejects tenant divergence before Qdrant calls', async () => {
    const adapter = new RuntimeQdrantAdapter();
    const useCase = new (await import('../api/src/ai/memory/index.js')).IndexMemoryDocumentUseCase(
      memory(adapter),
      new FakeEmbeddingProvider(8),
    );

    await expect(useCase.execute({
      tenantId: 'tenant_input',
      tenantContext: tenantContext(),
      module: 'support',
      content: 'safe memory',
    })).rejects.toThrow(/TenantContext/u);
    expect(adapter.upsertDocument).not.toHaveBeenCalled();
  });

  it('AI memory search uses TenantContext tenant for Qdrant collection', async () => {
    const adapter = new RuntimeQdrantAdapter([
      { id: 'memory-1', score: 0.9, content: 'answer', metadata: { ...memoryOwner('tenant_ctx', 'company_ctx') } },
    ]);
    const useCase = new (await import('../api/src/ai/memory/index.js')).SearchMemoryUseCase(
      memory(adapter),
      new FakeEmbeddingProvider(8),
    );
    const results = await useCase.execute({
      tenantId: 'tenant_ctx',
      tenantContext: tenantContext(),
      module: 'support',
      query: 'agenda',
    });

    expect(results).toHaveLength(1);
    expect(adapter.searches[0]?.collectionName).toBe('dz23_tenant_ctx_support');
  });

  it('Sofia forget rejects tenant divergence from TenantContext', async () => {
    const useCase = new RequestSofiaForgetUseCase(
      new InMemorySofiaForgetAuditRepository(),
      undefined,
      new InMemorySofiaForgetIdempotencyRepository(),
    );
    const request = authorizedForgetRequest({
      tenantId: 'tenant_input',
      tenantContext: tenantContext(),
    });

    await expect(useCase.execute(request)).rejects.toThrow(/TenantContext/u);
  });

  it('SofiaMemoryEngine uses TenantContext as source of truth', async () => {
    const adapter = new RuntimeQdrantAdapter();
    const engine = new SofiaMemoryEngine(memory(adapter), new FakeEmbeddingProvider(8), auditService());
    const result = await engine.remember({
      tenantId: 'tenant_ctx',
      companyId: 'company_ctx',
      tenantContext: tenantContext(),
      module: 'support',
      scope: 'company',
      content: 'cliente prefere manha',
      id: 'memory-ctx',
    });

    expect(result.collectionName).toBe('dz23_tenant_ctx_support');
    expect(result.source).toMatchObject({
      tenantId: 'tenant_ctx',
      companyId: 'company_ctx',
    });
    expect(adapter.documents[0]).toMatchObject({
      id: 'memory-ctx',
      tenantId: 'tenant_ctx',
      module: 'support',
    });
  });

  it('legacy tenantId fallback remains internal-only compatibility', async () => {
    const adapter = new RuntimeQdrantAdapter();
    const engine = new SofiaMemoryEngine(memory(adapter), new FakeEmbeddingProvider(8), auditService());

    await expect(engine.remember({
      tenantId: 'tenant_legacy',
      module: 'support',
      scope: 'tenant',
      content: 'legacy compatibility memory',
      id: 'memory-legacy',
    })).resolves.toMatchObject({
      memoryDocumentId: 'memory-legacy',
      collectionName: 'dz23_tenant_legacy_support',
    });
  });
});
