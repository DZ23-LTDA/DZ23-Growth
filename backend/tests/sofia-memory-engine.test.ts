import { describe, expect, it, vi } from 'vitest';

import {
  DisconnectedQdrantClientAdapter,
  FakeEmbeddingProvider,
  InMemoryAiMemoryAuditRepository,
  QdrantMemoryService,
  memoryOwner,
} from '../api/src/ai/memory/index.js';
import {
  InMemorySofiaForgetAuditRepository,
  SofiaContextBuilder,
  SofiaMemoryEngine,
  SofiaMemoryPolicyError,
} from '../api/src/ai/sofia/index.js';
import { ConfigService } from '../api/src/config/config.service.js';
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

/** SEG-13: item sem dono não é devolvido pela busca. */
const owner = memoryOwner('tenant_1');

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

  async search(_input: SearchInput): Promise<AiMemorySearchResult[]> {
    return this.results;
  }
}

function createAuditService(repository = new InMemoryAiMemoryAuditRepository()): AiMemoryAuditService {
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

function createMemory(adapter: QdrantClientAdapter = new FakeQdrantAdapter()): QdrantMemoryService {
  return new QdrantMemoryService(ConfigService.fromEnv(validEnv({
    QDRANT_VECTOR_SIZE: '8',
    AI_MEMORY_DEFAULT_TOP_K: '5',
    AI_MEMORY_SCORE_THRESHOLD: '0.5',
  })), adapter);
}

function createEngine(
  adapter?: QdrantClientAdapter,
  forgetAudit = new InMemorySofiaForgetAuditRepository(),
): SofiaMemoryEngine {
  return new SofiaMemoryEngine(createMemory(adapter), new FakeEmbeddingProvider(8), createAuditService(), forgetAudit);
}

describe('SofiaMemoryEngine', () => {
  it('remembers content with a valid tenant', async () => {
    const adapter = new FakeQdrantAdapter();
    const engine = createEngine(adapter);
    const result = await engine.remember({
      tenantId: 'tenant_1',
      module: 'support',
      scope: 'tenant',
      content: 'Preferencia do cliente por horario de manha',
      id: 'memory-1',
    });

    expect(result).toMatchObject({
      memoryDocumentId: 'memory-1',
      collectionName: 'dz23_tenant_1_support',
      source: {
        type: 'ai-memory',
        tenantId: 'tenant_1',
        module: 'support',
        scope: 'tenant',
      },
    });
    expect(adapter.documents).toHaveLength(1);
  });

  it('rejects remember without tenant', async () => {
    const engine = createEngine();

    await expect(engine.remember({
      tenantId: '',
      module: 'support',
      scope: 'tenant',
      content: 'memory',
    })).rejects.toMatchObject({
      code: 'SOFIA_MEMORY_TENANT_REQUIRED',
    });
  });

  it('rejects restricted memory without explicit authorization', async () => {
    const engine = createEngine();

    await expect(engine.remember({
      tenantId: 'tenant_1',
      module: 'support',
      scope: 'tenant',
      sensitivity: 'restricted',
      content: 'restricted content',
    })).rejects.toBeInstanceOf(SofiaMemoryPolicyError);
  });

  it('rejects empty content', async () => {
    const engine = createEngine();

    await expect(engine.remember({
      tenantId: 'tenant_1',
      module: 'support',
      scope: 'tenant',
      content: '   ',
    })).rejects.toMatchObject({
      code: 'SOFIA_MEMORY_CONTENT_REQUIRED',
    });
  });

  it('requires companyId for company scoped memory', async () => {
    const engine = createEngine();

    await expect(engine.remember({
      tenantId: 'tenant_1',
      module: 'support',
      scope: 'company',
      content: 'company memory',
    })).rejects.toMatchObject({
      code: 'SOFIA_MEMORY_COMPANY_REQUIRED',
    });
  });

  it('searches with topK', async () => {
    const adapter = new FakeQdrantAdapter([
      { id: 'memory-1', score: 0.8, content: 'safe result', metadata: { source: 'test', ...owner } },
    ]);
    const engine = createEngine(adapter);
    const results = await engine.search({
      tenantId: 'tenant_1',
      module: 'support',
      query: 'agenda',
      topK: 1,
    });

    expect(results).toHaveLength(1);
    expect(results[0]).toMatchObject({
      memoryDocumentId: 'memory-1',
      score: 0.8,
      content: 'safe result',
    });
  });

  it('filters invalid scores from search results', async () => {
    const adapter = new FakeQdrantAdapter([
      { id: 'valid', score: 0.7, content: 'valid', metadata: { ...owner } },
      { id: 'invalid-high', score: 1.2, content: 'invalid', metadata: { ...owner } },
      { id: 'invalid-low', score: -0.1, content: 'invalid', metadata: { ...owner } },
    ]);
    const engine = createEngine(adapter);
    const results = await engine.search({
      tenantId: 'tenant_1',
      module: 'support',
      query: 'agenda',
    });

    expect(results.map((result) => result.memoryDocumentId)).toEqual(['valid']);
  });

  it('context builder sorts by score', async () => {
    const adapter = new FakeQdrantAdapter([
      { id: 'low', score: 0.6, content: 'low', metadata: { ...owner } },
      { id: 'high', score: 0.95, content: 'high', metadata: { ...owner } },
    ]);
    const builder = new SofiaContextBuilder(createEngine(adapter));
    const context = await builder.build({
      tenantId: 'tenant_1',
      module: 'support',
      query: 'agenda',
    });

    expect(context.map((item) => item.source.memoryDocumentId)).toEqual(['high', 'low']);
  });

  it('context builder removes sensitive metadata', async () => {
    const adapter = new FakeQdrantAdapter([
      {
        id: 'memory-1',
        score: 0.9,
        content: 'contato [redacted-email]',
        metadata: { token: 'must-not-leak', email: 'cliente@example.com', ...owner },
      },
    ]);
    const builder = new SofiaContextBuilder(createEngine(adapter));
    const context = await builder.build({
      tenantId: 'tenant_1',
      module: 'support',
      query: 'cliente',
    });
    const serialized = JSON.stringify(context);

    expect(serialized).not.toContain('must-not-leak');
    expect(serialized).not.toContain('cliente@example.com');
    expect(context[0]?.metadata).toMatchObject({
      token: '[redacted]',
      email: '[redacted-email]',
    });
  });

  it('forget uses policy and schedules a safe request without deleting', async () => {
    const forgetAudit = new InMemorySofiaForgetAuditRepository();
    const engine = createEngine(undefined, forgetAudit);

    await expect(engine.forget(authorizedForgetRequest({
      tenantId: 'tenant_1',
      scope: 'memory_document',
      documentId: 'memory-1',
    }))).resolves.toMatchObject({
      success: true,
      status: 'scheduled',
      physicalDeleteExecuted: false,
      documentId: 'memory-1',
    });
    await expect(forgetAudit.listByTenant('tenant_1')).resolves.toHaveLength(3);
  });

  it('health is disconnected-safe', async () => {
    const engine = new SofiaMemoryEngine(
      createMemory(new DisconnectedQdrantClientAdapter()),
      new FakeEmbeddingProvider(8),
      createAuditService(),
    );

    await expect(engine.health()).resolves.toMatchObject({
      status: 'disconnected',
      aiMemoryStatus: 'disconnected',
      auditStatus: 'fallback',
    });
  });
});
