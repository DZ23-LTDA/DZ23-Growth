import { describe, expect, it, vi } from 'vitest';

import {
  FakeEmbeddingProvider,
  InMemoryAiMemoryAuditRepository,
  IndexMemoryDocumentUseCase,
  QdrantMemoryService,
  SearchMemoryUseCase,
  memoryOwner,
  redactAiMemoryContent,
  validateAiMemoryPolicy,
} from '../api/src/ai/memory/index.js';
import { ConfigService } from '../api/src/config/config.service.js';
import { validEnv } from './helpers/env.js';

import type {
  AiMemoryDocument,
  AiMemorySearchResult,
  CreateCollectionInput,
  QdrantAdapterHealth,
  QdrantClientAdapter,
  SearchInput,
} from '../api/src/ai/memory/index.js';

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
      id: 'doc-1',
      score: 0.95,
      content: 'Cliente email joao@example.com telefone 11999998888 CPF 123.456.789-10',
      metadata: { source: 'test', token: 'secret-token-value', ...memoryOwner('tenant_1') },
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

describe('AI Memory Policy and Audit', () => {
  it('allows official modules', () => {
    expect(validateAiMemoryPolicy({ module: 'customers' })).toMatchObject({
      allowed: true,
      module: 'customers',
    });
  });

  it('denies unknown modules', () => {
    expect(validateAiMemoryPolicy({ module: 'unknown' })).toMatchObject({
      allowed: false,
      code: 'AI_MEMORY_MODULE_NOT_ALLOWED',
    });
  });

  it('denies restricted sensitivity without explicit flag', () => {
    expect(validateAiMemoryPolicy({ module: 'customers', sensitivity: 'restricted' })).toMatchObject({
      allowed: false,
      code: 'AI_MEMORY_RESTRICTED_DENIED',
    });
  });

  it('requires metadata origin for financial module', () => {
    expect(validateAiMemoryPolicy({ module: 'financial', allowRestricted: true })).toMatchObject({
      allowed: false,
      code: 'AI_MEMORY_METADATA_REQUIRED',
    });
    expect(validateAiMemoryPolicy({
      module: 'financial',
      allowRestricted: true,
      metadata: { origin: 'erp' },
    })).toMatchObject({
      allowed: true,
      module: 'financial',
    });
  });

  it('requires sourceObjectKey for documents and contracts', () => {
    expect(validateAiMemoryPolicy({ module: 'documents' })).toMatchObject({
      allowed: false,
      code: 'AI_MEMORY_METADATA_REQUIRED',
    });
    expect(validateAiMemoryPolicy({ module: 'contracts' })).toMatchObject({
      allowed: false,
      code: 'AI_MEMORY_METADATA_REQUIRED',
    });
    expect(validateAiMemoryPolicy({
      module: 'documents',
      metadata: { sourceObjectKey: 'tenants/t1/doc.pdf' },
    })).toMatchObject({ allowed: true });
  });

  it('redacts sensitive conversation content before indexing', async () => {
    const adapter = new FakeQdrantAdapter();
    const useCase = new IndexMemoryDocumentUseCase(memory(adapter), new FakeEmbeddingProvider(8));

    await useCase.execute({
      tenantId: 'tenant_1',
      module: 'conversations',
      content: 'Email maria@example.com telefone 11988887777 CPF 123.456.789-10',
      id: 'memory-1',
    });

    expect(adapter.documents[0]?.content).toContain('[redacted-email]');
    expect(adapter.documents[0]?.content).toContain('[redacted-phone]');
    expect(adapter.documents[0]?.content).toContain('[redacted-document]');
    expect(adapter.documents[0]?.content).not.toContain('maria@example.com');
  });

  it('records audit events for successful index', async () => {
    const audit = new InMemoryAiMemoryAuditRepository();
    const useCase = new IndexMemoryDocumentUseCase(memory(), new FakeEmbeddingProvider(8), audit);

    await useCase.execute({
      tenantId: 'tenant_1',
      module: 'documents',
      content: 'Document content',
      metadata: { sourceObjectKey: 'tenants/t1/doc.pdf', token: 'secret' },
      id: 'memory-1',
    });

    const events = await audit.listByTenant('tenant_1');
    expect(events.map((event) => event.action)).toEqual([
      'memory_index_requested',
      'memory_index_allowed',
      'memory_index_stored',
    ]);
    expect(JSON.stringify(events)).not.toContain('secret');
  });

  it('records audit event for denied index', async () => {
    const audit = new InMemoryAiMemoryAuditRepository();
    const useCase = new IndexMemoryDocumentUseCase(memory(), new FakeEmbeddingProvider(8), audit);

    await expect(useCase.execute({
      tenantId: 'tenant_1',
      module: 'unknown',
      content: 'Denied',
    })).rejects.toThrow('AI_MEMORY_MODULE_NOT_ALLOWED');

    const events = await audit.listByTenant('tenant_1');
    expect(events.map((event) => event.action)).toEqual(['memory_index_requested', 'memory_index_denied']);
    expect(events[1]).toMatchObject({
      status: 'denied',
      payload: { code: 'AI_MEMORY_MODULE_NOT_ALLOWED' },
    });
  });

  it('records audit event for completed search', async () => {
    const audit = new InMemoryAiMemoryAuditRepository();
    const useCase = new SearchMemoryUseCase(memory(), new FakeEmbeddingProvider(8), audit);
    const results = await useCase.execute({
      tenantId: 'tenant_1',
      module: 'support',
      query: 'email maria@example.com',
    });

    expect(results[0]?.content).toContain('[redacted-email]');
    const events = await audit.listByTenant('tenant_1');
    expect(events.map((event) => event.action)).toEqual(['memory_search_requested', 'memory_search_completed']);
    expect(events[1]).toMatchObject({
      payload: {
        resultCount: 1,
      },
    });
  });

  it('audit does not record vectors or secrets', async () => {
    const audit = new InMemoryAiMemoryAuditRepository();
    const useCase = new IndexMemoryDocumentUseCase(memory(), new FakeEmbeddingProvider(8), audit);

    await useCase.execute({
      tenantId: 'tenant_1',
      module: 'support',
      content: 'token=secret-value password=hidden',
      metadata: { apiKey: 'must-not-leak' },
      id: 'memory-1',
    });

    const serialized = JSON.stringify(await audit.listByTenant('tenant_1'));
    expect(serialized).not.toContain('secret-value');
    expect(serialized).not.toContain('must-not-leak');
    expect(serialized).not.toContain('vector');
    expect(serialized).not.toContain('[0.');
  });

  it('redacts email, phone, CPF and CNPJ', () => {
    const redacted = redactAiMemoryContent(
      'a@b.com 11999998888 123.456.789-10 12.345.678/0001-90 api_key=abc',
    );

    expect(redacted).toContain('[redacted-email]');
    expect(redacted).toContain('[redacted-phone]');
    expect(redacted).toContain('[redacted-document]');
    expect(redacted).toContain('[redacted-secret]');
    expect(redacted).not.toContain('a@b.com');
    expect(redacted).not.toContain('123.456.789-10');
  });
});
