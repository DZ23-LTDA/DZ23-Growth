import { describe, expect, it, vi } from 'vitest';

import { ConfigService } from '../api/src/config/config.service.js';
import {
  DisconnectedQdrantClientAdapter,
  FakeEmbeddingProvider,
  IndexMemoryDocumentUseCase,
  OllamaEmbeddingProvider,
  QdrantMemoryService,
  memoryOwner,
  SearchMemoryUseCase,
  buildAiMemoryCollectionName,
  createQdrantMemoryConfig,
  createQdrantRuntimeAdapter,
} from '../api/src/ai/memory/index.js';
import { buildTestApp } from './helpers/app.js';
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
  readonly deleteDocument = vi.fn(async (_collectionName: string, documentId: string) => {
    const index = this.documents.findIndex((document) => document.id === documentId);
    if (index >= 0) {
      this.documents.splice(index, 1);
    }
  });
  readonly search = vi.fn(async (_input: SearchInput): Promise<AiMemorySearchResult[]> => [
    { id: 'doc-1', score: 0.91, content: 'high score', metadata: { source: 'test', ...memoryOwner('tenant_1') } },
    { id: 'doc-2', score: 0.2, content: 'low score', metadata: { source: 'test', ...memoryOwner('tenant_1') } },
  ]);
  readonly shutdown = vi.fn(async () => undefined);

  constructor(private readonly connected = true) {}

  async health(): Promise<QdrantAdapterHealth> {
    return {
      status: this.connected ? 'connected' : 'disconnected',
      provider: 'qdrant',
      checkedAt: new Date().toISOString(),
      ...(this.connected ? {} : { error: 'Qdrant unavailable.' }),
    };
  }

  async collectionExists(collectionName: string): Promise<boolean> {
    return this.collections.has(collectionName);
  }
}

describe('AI Memory Qdrant Core', () => {
  it('accepts valid AI memory config', () => {
    const config = ConfigService.fromEnv(validEnv({
      QDRANT_VECTOR_SIZE: '12',
      QDRANT_DISTANCE: 'Dot',
      AI_MEMORY_ENABLED: 'true',
      AI_MEMORY_DEFAULT_TOP_K: '7',
      AI_MEMORY_SCORE_THRESHOLD: '0.5',
    }));

    expect(createQdrantMemoryConfig(config.env)).toMatchObject({
      url: 'http://qdrant-dz23:6333',
      collectionPrefix: 'dz23',
      vectorSize: 12,
      distance: 'Dot',
      enabled: true,
      defaultTopK: 7,
      scoreThreshold: 0.5,
    });
  });

  it('prefers the internal Qdrant URL for server-side runtime', () => {
    const config = ConfigService.fromEnv(validEnv({
      QDRANT_INTERNAL_URL: 'http://qdrant-internal:6333',
      QDRANT_URL: 'https://qdrant-public.example.com',
    }));

    expect(createQdrantMemoryConfig(config.env).url).toBe('http://qdrant-internal:6333');
  });

  it('uses the HTTP adapter in production when AI memory is enabled', () => {
    const config = ConfigService.fromEnv(validEnv({
      NODE_ENV: 'production',
      AI_MEMORY_ENABLED: 'true',
    }));

    expect(createQdrantRuntimeAdapter(config).adapterType).toBe('http');
  });

  it('keeps a disconnected Qdrant adapter in test without an explicit runtime fetch', () => {
    const config = ConfigService.fromEnv(validEnv({
      NODE_ENV: 'test',
      AI_MEMORY_ENABLED: 'true',
    }));

    expect(createQdrantRuntimeAdapter(config).adapterType).toBe('disconnected');
  });

  it('rejects invalid AI memory config', () => {
    expect(() => ConfigService.fromEnv(validEnv({ QDRANT_VECTOR_SIZE: '0' }))).toThrow();
    expect(() => ConfigService.fromEnv(validEnv({ QDRANT_DISTANCE: 'Manhattan' }))).toThrow();
    expect(() => ConfigService.fromEnv(validEnv({ AI_MEMORY_SCORE_THRESHOLD: '2' }))).toThrow();
    expect(() => ConfigService.fromEnv(validEnv({ QDRANT_API_KEY: '' }))).toThrow();
  });

  it('builds safe tenant-scoped collection names', () => {
    expect(buildAiMemoryCollectionName('dz23', 'tenant_1', 'sofia').name).toBe('dz23_tenant_1_sofia');
  });

  it('requires valid tenant and module collection segments', () => {
    expect(() => buildAiMemoryCollectionName('dz23', '', 'sofia')).toThrow();
    expect(() => buildAiMemoryCollectionName('dz23', '../tenant', 'sofia')).toThrow();
    expect(() => buildAiMemoryCollectionName('dz23', 'tenant_1', 'module/path')).toThrow();
  });

  it('fake embedding provider returns the configured vector size', async () => {
    const embeddings = new FakeEmbeddingProvider(8);

    await expect(embeddings.embedText('hello')).resolves.toHaveLength(8);
    await expect(embeddings.embedBatch(['a', 'b'])).resolves.toEqual([
      expect.arrayContaining([expect.any(Number)]),
      expect.arrayContaining([expect.any(Number)]),
    ]);
  });

  it('uses Ollama embeddings for local Sofia memory and normalizes vector size', async () => {
    const fetchMock = vi.fn<typeof fetch>(async () => new Response(JSON.stringify({
      embeddings: [[0.1, 0.2, 0.3], [0.4, 0.5, 0.6]],
    }), { status: 200 }));
    const embeddings = new OllamaEmbeddingProvider({
      baseUrl: 'http://ollama-dz23:11434',
      model: 'nomic-embed-text',
      vectorSize: 5,
      fetch: fetchMock,
    });

    await expect(embeddings.embedBatch(['cliente pediu agenda', 'Sofia respondeu']))
      .resolves.toEqual([
        [0.1, 0.2, 0.3, 0, 0],
        [0.4, 0.5, 0.6, 0, 0],
      ]);
    expect(fetchMock).toHaveBeenCalledWith(
      'http://ollama-dz23:11434/api/embed',
      expect.objectContaining({
        method: 'POST',
        body: JSON.stringify({
          model: 'nomic-embed-text',
          input: ['cliente pediu agenda', 'Sofia respondeu'],
        }),
      }),
    );
  });

  it('falls back to the legacy Ollama embeddings endpoint when batch embed is unavailable', async () => {
    const fetchMock = vi.fn<typeof fetch>(async (url) => {
      if (String(url).endsWith('/api/embed')) {
        return new Response(JSON.stringify({ error: 'not found' }), { status: 404 });
      }

      return new Response(JSON.stringify({ embedding: [0.1, 0.2, 0.3, 0.4] }), { status: 200 });
    });
    const embeddings = new OllamaEmbeddingProvider({
      baseUrl: 'http://ollama-dz23:11434',
      model: 'nomic-embed-text',
      vectorSize: 2,
      fetch: fetchMock,
    });

    await expect(embeddings.embedText('memoria local')).resolves.toEqual([0.1, 0.2]);
    expect(fetchMock).toHaveBeenLastCalledWith(
      'http://ollama-dz23:11434/api/embeddings',
      expect.objectContaining({
        method: 'POST',
        body: JSON.stringify({
          model: 'nomic-embed-text',
          prompt: 'memoria local',
        }),
      }),
    );
  });

  it('indexes a memory document with mocks', async () => {
    const adapter = new FakeQdrantAdapter();
    const config = ConfigService.fromEnv(validEnv({ QDRANT_VECTOR_SIZE: '8' }));
    const memory = new QdrantMemoryService(config, adapter);
    const useCase = new IndexMemoryDocumentUseCase(memory, new FakeEmbeddingProvider(8));
    const result = await useCase.execute({
      tenantId: 'tenant_1',
      module: 'support',
      content: 'Sofia memory',
      metadata: { source: 'test' },
      id: 'memory-1',
    });

    expect(result).toEqual({
      memoryDocumentId: 'memory-1',
      collectionName: 'dz23_tenant_1_support',
    });
    expect(adapter.createCollection).toHaveBeenCalledWith(expect.objectContaining({
      collectionName: 'dz23_tenant_1_support',
      vectorSize: 8,
      distance: 'Cosine',
    }));
    expect(adapter.upsertDocument).toHaveBeenCalledWith('dz23_tenant_1_support', expect.objectContaining({
      id: 'memory-1',
      tenantId: 'tenant_1',
      module: 'support',
      vector: expect.arrayContaining([expect.any(Number)]),
    }));
  });

  it('searches memory with mocks and applies score threshold', async () => {
    const adapter = new FakeQdrantAdapter();
    const config = ConfigService.fromEnv(validEnv({
      QDRANT_VECTOR_SIZE: '8',
      AI_MEMORY_DEFAULT_TOP_K: '2',
      AI_MEMORY_SCORE_THRESHOLD: '0.7',
    }));
    const memory = new QdrantMemoryService(config, adapter);
    const useCase = new SearchMemoryUseCase(memory, new FakeEmbeddingProvider(8));
    const results = await useCase.execute({
      tenantId: 'tenant_1',
      module: 'support',
      query: 'agenda',
    });

    expect(results).toHaveLength(1);
    expect(results[0]).toMatchObject({ id: 'doc-1', score: 0.91 });
    expect(adapter.search).toHaveBeenCalledWith(expect.objectContaining({
      collectionName: 'dz23_tenant_1_support',
      topK: 2,
    }));
  });

  it('reports qdrant disconnected health without throwing', async () => {
    const memory = new QdrantMemoryService(
      ConfigService.fromEnv(validEnv({ AI_MEMORY_ENABLED: 'true' })),
      new DisconnectedQdrantClientAdapter(),
    );

    await expect(memory.health()).resolves.toMatchObject({
      status: 'disconnected',
      provider: 'qdrant',
      qdrantStatus: 'disconnected',
      adapter: 'disconnected',
      enabled: true,
      error: 'Qdrant client is not connected.',
    });
  });

  it('readiness includes aiMemory without failing the API', async () => {
    const context = await buildTestApp({ AI_MEMORY_ENABLED: 'true' });
    const response = await context.app.inject({ method: 'GET', url: '/api/internal/ready', headers: { 'x-internal-service-token': 'dz23-test-internal-token-7fcd6a9e4b218530' } });
    const body = response.json();

    expect(response.statusCode).toBe(200);
    expect(body.data.aiMemory).toMatchObject({
      status: 'disconnected',
      provider: 'qdrant',
      qdrantStatus: 'disconnected',
      adapter: 'disconnected',
      enabled: true,
    });

    await context.close();
  });

  it('does not expose Qdrant API key in disconnected errors', async () => {
    const apiKey = 'placeholder-qdrant-api-key';
    const memory = new QdrantMemoryService(
      ConfigService.fromEnv(validEnv({ QDRANT_API_KEY: apiKey, AI_MEMORY_ENABLED: 'true' })),
      new DisconnectedQdrantClientAdapter(),
    );
    const health = await memory.health();

    expect(JSON.stringify(health)).not.toContain(apiKey);
  });
});
