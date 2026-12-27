import { describe, expect, it, vi } from 'vitest';

import { ConfigService } from '../api/src/config/config.service.js';
import {
  QdrantError,
  QdrantHttpClientAdapter,
  createQdrantMemoryConfig,
} from '../api/src/ai/memory/index.js';
import { validEnv } from './helpers/env.js';

import type { QdrantMemoryConfig } from '../api/src/ai/memory/index.js';

type FetchMock = ReturnType<typeof vi.fn<Parameters<typeof fetch>, ReturnType<typeof fetch>>>;

function config(overrides: NodeJS.ProcessEnv = {}): QdrantMemoryConfig {
  return createQdrantMemoryConfig(ConfigService.fromEnv(validEnv({
    QDRANT_TIMEOUT_MS: '50',
    QDRANT_RETRY_ATTEMPTS: '1',
    QDRANT_RETRY_BACKOFF_MS: '0',
    ...overrides,
  })).env);
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

function fetchMock(...responses: Array<Response | Error>): FetchMock {
  const mock = vi.fn<Parameters<typeof fetch>, ReturnType<typeof fetch>>();

  for (const response of responses) {
    if (response instanceof Error) {
      mock.mockRejectedValueOnce(response);
    } else {
      mock.mockResolvedValueOnce(response);
    }
  }

  return mock;
}

describe('QdrantHttpClientAdapter', () => {
  it('returns connected health when Qdrant health endpoint responds', async () => {
    const fetch = fetchMock(
      new Response('healthz check passed', { status: 200 }),
      jsonResponse({ result: { collections: [] } }),
    );
    const adapter = new QdrantHttpClientAdapter(config(), fetch);

    await expect(adapter.health()).resolves.toMatchObject({
      status: 'connected',
      provider: 'qdrant',
    });
    expect(fetch).toHaveBeenCalledWith('http://qdrant-dz23:6333/healthz', expect.objectContaining({
      method: 'GET',
    }));
    expect(fetch).toHaveBeenCalledWith('http://qdrant-dz23:6333/collections', expect.objectContaining({
      method: 'GET',
    }));
  });

  it('returns disconnected health on timeout', async () => {
    const fetch = vi.fn<Parameters<typeof globalThis.fetch>, ReturnType<typeof globalThis.fetch>>((_url, init) => new Promise((_resolve, reject) => {
      init?.signal?.addEventListener('abort', () => {
        reject(new DOMException('aborted', 'AbortError'));
      });
    }));
    const adapter = new QdrantHttpClientAdapter(config({ QDRANT_TIMEOUT_MS: '1' }), fetch);

    await expect(adapter.health()).resolves.toMatchObject({
      status: 'disconnected',
      error: 'QDRANT_TIMEOUT',
    });
  });

  it('detects existing collections', async () => {
    const fetch = fetchMock(jsonResponse({ result: { status: 'green' } }));
    const adapter = new QdrantHttpClientAdapter(config(), fetch);

    await expect(adapter.collectionExists('dz23_tenant_sofia')).resolves.toBe(true);
    expect(fetch).toHaveBeenCalledWith(
      'http://qdrant-dz23:6333/collections/dz23_tenant_sofia',
      expect.objectContaining({ method: 'GET' }),
    );
  });

  it('returns false when collection is missing', async () => {
    const fetch = fetchMock(jsonResponse({ status: 'not_found' }, 404));
    const adapter = new QdrantHttpClientAdapter(config(), fetch);

    await expect(adapter.collectionExists('missing')).resolves.toBe(false);
  });

  it('creates collections with vector config', async () => {
    const fetch = fetchMock(jsonResponse({ result: true }));
    const adapter = new QdrantHttpClientAdapter(config({ QDRANT_VECTOR_SIZE: '8' }), fetch);

    await adapter.createCollection({
      collectionName: 'dz23_tenant_sofia',
      vectorSize: 8,
      distance: 'Cosine',
    });

    const body = JSON.parse(String((fetch.mock.calls[0]?.[1] as RequestInit).body));
    expect(body).toEqual({
      vectors: {
        size: 8,
        distance: 'Cosine',
      },
    });
  });

  it('upserts documents', async () => {
    const fetch = fetchMock(jsonResponse({ result: true }));
    const adapter = new QdrantHttpClientAdapter(config(), fetch);

    await adapter.upsertDocument('dz23_tenant_sofia', {
      id: 'doc-1',
      tenantId: 'tenant_1',
      module: 'sofia',
      content: 'memory',
      metadata: { source: 'test' },
      vector: [0.1, 0.2],
    });

    const body = JSON.parse(String((fetch.mock.calls[0]?.[1] as RequestInit).body));
    // `doc-1` não é inteiro sem sinal nem UUID, e o Qdrant recusa essa forma
    // com HTTP 400. Este teste afirmava o contrário até 2026-08-27, e era esse
    // contrato que fazia 416 de 426 indexações falharem em produção sem que
    // nenhum teste percebesse. O identificador vai convertido; a chave
    // original sobrevive em `documentKey`.
    expect(body.points[0]).toMatchObject({
      id: expect.stringMatching(
        /^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u,
      ) as unknown,
      vector: [0.1, 0.2],
      payload: {
        tenantId: 'tenant_1',
        module: 'sofia',
        content: 'memory',
        documentKey: 'doc-1',
      },
    });
  });

  it('deletes documents', async () => {
    const fetch = fetchMock(jsonResponse({ result: true }));
    const adapter = new QdrantHttpClientAdapter(config(), fetch);

    await adapter.deleteDocument('dz23_tenant_sofia', 'doc-1');

    const body = JSON.parse(String((fetch.mock.calls[0]?.[1] as RequestInit).body));
    // Apagar tem de usar a MESMA conversão da gravação. Se divergir, o
    // esquecimento pedido pelo titular procura um ponto que nunca existiu e
    // não remove nada — falhando calado, que é o pior modo de falhar.
    const gravacao = fetchMock(jsonResponse({ result: true }));
    await new QdrantHttpClientAdapter(config(), gravacao).upsertDocument('dz23_tenant_sofia', {
      id: 'doc-1',
      tenantId: 'tenant_1',
      module: 'sofia',
      content: 'memory',
      metadata: {},
      vector: [0.1, 0.2],
    });
    const corpoGravacao = JSON.parse(
      String((gravacao.mock.calls[0]?.[1] as RequestInit).body),
    ) as { points: Array<{ id: string }> };

    expect(body).toEqual({ points: [corpoGravacao.points[0]!.id] });
  });

  it('searches and normalizes results', async () => {
    const fetch = fetchMock(jsonResponse({
      result: [
        {
          id: 'doc-1',
          score: 0.9,
          payload: {
            content: 'result',
            metadata: { source: 'test' },
          },
        },
      ],
    }));
    const adapter = new QdrantHttpClientAdapter(config(), fetch);

    await expect(adapter.search({
      collectionName: 'dz23_tenant_sofia',
      vector: [0.1],
      topK: 1,
      owner: { tenantId: 'tenant_1', companyId: 'company-1' },
    })).resolves.toEqual([
      {
        id: 'doc-1',
        score: 0.9,
        content: 'result',
        metadata: { source: 'test' },
      },
    ]);
  });

  it('normalizes permission denied responses', async () => {
    const fetch = fetchMock(jsonResponse({ status: 'forbidden' }, 403));
    const adapter = new QdrantHttpClientAdapter(config(), fetch);

    await expect(adapter.createCollection({
      collectionName: 'dz23_tenant_sofia',
      vectorSize: 8,
      distance: 'Cosine',
    })).rejects.toMatchObject({
      code: 'QDRANT_PERMISSION_DENIED',
      message: 'Qdrant permission denied.',
    });
  });

  it('normalizes invalid JSON responses', async () => {
    const fetch = fetchMock(new Response('not-json', { status: 200 }));
    const adapter = new QdrantHttpClientAdapter(config(), fetch);

    await expect(adapter.search({
      collectionName: 'dz23_tenant_sofia',
      vector: [0.1],
      topK: 1,
      owner: { tenantId: 'tenant_1', companyId: 'company-1' },
    })).rejects.toMatchObject({
      code: 'QDRANT_INVALID_RESPONSE',
    });
  });

  it('retries transient failures with backoff', async () => {
    const fetch = fetchMock(
      jsonResponse({ status: 'unavailable' }, 503),
      jsonResponse({ result: { ok: true } }),
    );
    const adapter = new QdrantHttpClientAdapter(config({
      QDRANT_RETRY_ATTEMPTS: '2',
      QDRANT_RETRY_BACKOFF_MS: '0',
    }), fetch);

    await expect(adapter.collectionExists('dz23_tenant_sofia')).resolves.toBe(true);
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it('does not expose API key in normalized errors', async () => {
    const apiKey = 'placeholder-qdrant-api-key';
    const fetch = fetchMock(new Error(`network failed with ${apiKey}`));
    const adapter = new QdrantHttpClientAdapter(config({ QDRANT_API_KEY: apiKey }), fetch);

    try {
      await adapter.createCollection({
        collectionName: 'dz23_tenant_sofia',
        vectorSize: 8,
        distance: 'Cosine',
      });
      throw new Error('Expected Qdrant adapter to throw.');
    } catch (error) {
      expect(error).toBeInstanceOf(QdrantError);
      expect(JSON.stringify(error)).not.toContain(apiKey);
      expect(error instanceof Error ? error.message : '').not.toContain(apiKey);
    }
  });
});
