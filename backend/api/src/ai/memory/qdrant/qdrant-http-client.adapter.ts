import { createHash } from 'node:crypto';

import { QdrantError, normalizeQdrantHttpError } from './qdrant.errors.js';

import type {
  AiMemoryDocument,
  AiMemorySearchResult,
} from '../documents/ai-memory.types.js';
import type { QdrantMemoryConfig } from './qdrant.config.js';
import type {
  AiMemoryDeleteFilter,
  CreateCollectionInput,
  QdrantAdapterHealth,
  QdrantClientAdapter,
  SearchInput,
} from './qdrant-client.adapter.js';

type Fetch = typeof fetch;

type QdrantResponse<T> = {
  result?: T;
  status?: string;
};

type QdrantSearchPoint = {
  id: string | number;
  score: number;
  payload?: {
    content?: unknown;
    metadata?: unknown;
    documentKey?: unknown;
  };
};

/**
 * O Qdrant só aceita identificador de ponto como inteiro sem sinal ou UUID.
 *
 * A Sofia identifica a memória de conversa por `sofia:{provedor}:{mensagem}:in`,
 * que é legível e naturalmente idempotente — a mesma mensagem produz a mesma
 * chave. Mandado cru, o Qdrant devolvia 400 e a gravação falhava calada: as
 * coleções `_conversations` ficaram todas vazias, com 416 falhas registradas na
 * auditoria, e a Sofia nunca teve memória de conversa.
 *
 * A conversão é determinística (UUID v5 sobre a chave original), então a
 * idempotência se mantém: reprocessar a mesma mensagem sobrescreve o mesmo
 * ponto em vez de duplicar. A chave original vai no payload, para que o
 * documento continue rastreável a partir do Qdrant.
 */
const NAMESPACE_DZ23 = '6ba7b810-9dad-11d1-80b4-00c04fd430c8';

function identificadorParaQdrant(id: string): string | number {
  // Só aproveita a forma numérica quando ela sobrevive a `Number` sem perder
  // precisão. Um identificador de 20 dígitos vira outro número em ponto
  // flutuante, e dois documentos distintos passariam a disputar o mesmo
  // ponto. Acima de 2^53 o caminho correto é o UUID determinístico.
  if (/^\d+$/u.test(id) && Number.isSafeInteger(Number(id))) return Number(id);
  if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu.test(id)) return id;

  // UUID v5 requires SHA-1 by specification. This is a stable identifier, not
  // a password, signature, integrity check or confidentiality boundary.
  // Changing it would orphan already persisted Qdrant points.
  const digest = createHash('sha1')
    .update(Buffer.concat([Buffer.from(NAMESPACE_DZ23.replaceAll('-', ''), 'hex'), Buffer.from(id, 'utf8')]))
    .digest();
  const bytes = Buffer.from(digest.subarray(0, 16));
  bytes[6] = (bytes[6]! & 0x0f) | 0x50;
  bytes[8] = (bytes[8]! & 0x3f) | 0x80;
  const hex = bytes.toString('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

export class QdrantHttpClientAdapter implements QdrantClientAdapter {
  constructor(
    private readonly config: QdrantMemoryConfig,
    private readonly fetchFn: Fetch = fetch,
  ) {}

  async health(): Promise<QdrantAdapterHealth> {
    try {
      await this.requestStatus('/healthz', { method: 'GET' }, 'QDRANT_UNAVAILABLE');
      await this.requestStatus('/collections', { method: 'GET' }, 'QDRANT_UNAVAILABLE');

      return {
        status: 'connected',
        provider: 'qdrant',
        checkedAt: new Date().toISOString(),
      };
    } catch (error) {
      return {
        status: 'disconnected',
        provider: 'qdrant',
        checkedAt: new Date().toISOString(),
        error: error instanceof QdrantError ? error.code : 'QDRANT_UNAVAILABLE',
      };
    }
  }

  async collectionExists(collectionName: string): Promise<boolean> {
    try {
      await this.request<unknown>(`/collections/${encodeURIComponent(collectionName)}`, {
        method: 'GET',
      }, 'QDRANT_COLLECTION_NOT_FOUND');

      return true;
    } catch (error) {
      if (error instanceof QdrantError && error.code === 'QDRANT_COLLECTION_NOT_FOUND') {
        return false;
      }

      throw error;
    }
  }

  async createCollection(input: CreateCollectionInput): Promise<void> {
    await this.request<unknown>(`/collections/${encodeURIComponent(input.collectionName)}`, {
      method: 'PUT',
      body: JSON.stringify({
        vectors: {
          size: input.vectorSize,
          distance: input.distance,
        },
      }),
    }, 'QDRANT_OPERATION_FAILED');
  }

  async upsertDocument(collectionName: string, document: AiMemoryDocument): Promise<void> {
    await this.request<unknown>(`/collections/${encodeURIComponent(collectionName)}/points?wait=true`, {
      method: 'PUT',
      body: JSON.stringify({
        points: [
          {
            id: identificadorParaQdrant(document.id),
            vector: document.vector,
            payload: {
              tenantId: document.tenantId,
              module: document.module,
              content: document.content,
              // A chave de origem, para o documento continuar rastreável a
              // partir do Qdrant depois da conversão do identificador.
              documentKey: document.id,
              metadata: document.metadata,
            },
          },
        ],
      }),
    }, 'QDRANT_OPERATION_FAILED');
  }

  async deleteDocument(collectionName: string, documentId: string): Promise<void> {
    await this.deleteDocuments(collectionName, [documentId]);
  }

  async deleteDocuments(collectionName: string, documentIds: readonly string[]): Promise<void> {
    await this.request<unknown>(`/collections/${encodeURIComponent(collectionName)}/points/delete?wait=true`, {
      method: 'POST',
      body: JSON.stringify({
        // A mesma conversão da gravação. Sem ela o apagamento procuraria por um
        // identificador que nunca existiu no Qdrant, e o esquecimento pedido
        // pelo titular não removeria nada — falhando calado.
        points: documentIds.map(identificadorParaQdrant),
      }),
    }, 'QDRANT_OPERATION_FAILED');
  }

  async deleteWhere(collectionName: string, input: AiMemoryDeleteFilter): Promise<number> {
    const filter = {
      must: [
        ...(input.companyId === undefined ? [] : [
          { key: 'metadata.tenantId', match: { value: input.tenantId } },
          { key: 'metadata.companyId', match: { value: input.companyId } },
        ]),
        ...(input.documentId === undefined ? [] : [{ has_id: [identificadorParaQdrant(input.documentId)] }]),
        ...Object.entries(input.metadata ?? {}).map(([key, value]) => ({ key: `metadata.${key}`, match: { value } })),
      ],
    };
    const points = `/collections/${encodeURIComponent(collectionName)}/points`;
    const { count } = await this.request<{ count: number }>(`${points}/count`, { method: 'POST', body: JSON.stringify({ filter, exact: true }) }, 'QDRANT_OPERATION_FAILED');
    if (count > 0) await this.request<unknown>(`${points}/delete?wait=true`, { method: 'POST', body: JSON.stringify({ filter }) }, 'QDRANT_OPERATION_FAILED');
    return count;
  }

  async search(input: SearchInput): Promise<AiMemorySearchResult[]> {
    const response = await this.request<QdrantSearchPoint[]>(`/collections/${encodeURIComponent(input.collectionName)}/points/search`, {
      method: 'POST',
      body: JSON.stringify({
        vector: input.vector,
        limit: input.topK,
        with_payload: true,
        filter: {
          must: [
            { key: 'metadata.tenantId', match: { value: input.owner.tenantId } },
            { key: 'metadata.companyId', match: { value: input.owner.companyId } },
          ],
        },
      }),
    }, 'QDRANT_OPERATION_FAILED');

    if (!Array.isArray(response)) {
      throw new QdrantError('QDRANT_INVALID_RESPONSE', 'Qdrant returned an invalid response.');
    }

    return response.map((point) => ({
      id: String(point.id),
      score: point.score,
      content: typeof point.payload?.content === 'string' ? point.payload.content : '',
      metadata: isMetadata(point.payload?.metadata) ? point.payload.metadata : {},
      ...(typeof point.payload?.documentKey === 'string' ? { documentKey: point.payload.documentKey } : {}),
    }));
  }

  /**
   * SEG-13: itens gravados antes da etiqueta de empresa. A busca não os devolve; aqui são contados e, com `apply`,
   * apagados. Devolve a contagem por coleção do prefixo.
   */
  async forgetUnowned(apply: boolean): Promise<Array<{ collectionName: string; count: number }>> {
    const { collections } = await this.request<{ collections: Array<{ name: string }> }>('/collections', { method: 'GET' }, 'QDRANT_OPERATION_FAILED');
    const filter = { must: [{ is_empty: { key: 'metadata.companyId' } }] };
    const found: Array<{ collectionName: string; count: number }> = [];
    for (const { name } of collections.filter((item) => item.name.startsWith(`${this.config.collectionPrefix}_`))) {
      const points = `/collections/${encodeURIComponent(name)}/points`;
      const { count } = await this.request<{ count: number }>(`${points}/count`, { method: 'POST', body: JSON.stringify({ filter, exact: true }) }, 'QDRANT_OPERATION_FAILED');
      if (count === 0) continue;
      if (apply) await this.request<unknown>(`${points}/delete?wait=true`, { method: 'POST', body: JSON.stringify({ filter }) }, 'QDRANT_OPERATION_FAILED');
      found.push({ collectionName: name, count });
    }
    return found;
  }

  async shutdown(): Promise<void> {
    return Promise.resolve();
  }

  private async request<T>(
    path: string,
    init: RequestInit,
    fallback: QdrantErrorCode,
  ): Promise<T> {
    let lastError: unknown;

    for (let attempt = 1; attempt <= this.config.retryAttempts; attempt += 1) {
      try {
        return await this.requestOnce<T>(path, init, fallback);
      } catch (error) {
        lastError = error;

        if (attempt < this.config.retryAttempts && this.shouldRetry(error)) {
          await this.delay(this.config.retryBackoffMs * attempt);
          continue;
        }

        throw error;
      }
    }

    throw lastError instanceof Error ? lastError : new QdrantError('QDRANT_UNAVAILABLE', 'Qdrant service is unavailable.');
  }

  private async requestStatus(
    path: string,
    init: RequestInit,
    fallback: QdrantErrorCode,
  ): Promise<void> {
    let lastError: unknown;

    for (let attempt = 1; attempt <= this.config.retryAttempts; attempt += 1) {
      try {
        await this.requestStatusOnce(path, init, fallback);
        return;
      } catch (error) {
        lastError = error;

        if (attempt < this.config.retryAttempts && this.shouldRetry(error)) {
          await this.delay(this.config.retryBackoffMs * attempt);
          continue;
        }

        throw error;
      }
    }

    throw lastError instanceof Error ? lastError : new QdrantError('QDRANT_UNAVAILABLE', 'Qdrant service is unavailable.');
  }

  private async requestStatusOnce(
    path: string,
    init: RequestInit,
    fallback: QdrantErrorCode,
  ): Promise<void> {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), this.config.timeoutMs);

    try {
      const response = await this.fetchFn(this.url(path), {
        ...init,
        headers: this.headers(init.headers),
        signal: controller.signal,
      });

      if (!response.ok) {
        throw normalizeQdrantHttpError(response.status, fallback);
      }
    } catch (error) {
      if (isAbortError(error)) {
        throw new QdrantError('QDRANT_TIMEOUT', 'Qdrant request timed out.');
      }

      if (error instanceof QdrantError) {
        throw error;
      }

      throw new QdrantError('QDRANT_UNAVAILABLE', 'Qdrant service is unavailable.');
    } finally {
      clearTimeout(timeout);
    }
  }

  private async requestOnce<T>(
    path: string,
    init: RequestInit,
    fallback: QdrantErrorCode,
  ): Promise<T> {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), this.config.timeoutMs);

    try {
      const response = await this.fetchFn(this.url(path), {
        ...init,
        headers: this.headers(init.headers),
        signal: controller.signal,
      });

      if (!response.ok) {
        throw normalizeQdrantHttpError(response.status, fallback);
      }

      const payload = await this.readJson(response);

      return payload.result as T;
    } catch (error) {
      if (isAbortError(error)) {
        throw new QdrantError('QDRANT_TIMEOUT', 'Qdrant request timed out.');
      }

      if (error instanceof QdrantError) {
        throw error;
      }

      throw new QdrantError('QDRANT_UNAVAILABLE', 'Qdrant service is unavailable.');
    } finally {
      clearTimeout(timeout);
    }
  }

  private async readJson(response: Response): Promise<QdrantResponse<unknown>> {
    try {
      return await response.json() as QdrantResponse<unknown>;
    } catch {
      throw new QdrantError('QDRANT_INVALID_RESPONSE', 'Qdrant returned an invalid response.');
    }
  }

  private headers(headers?: RequestInit['headers']): Headers {
    const result = new Headers(headers);
    result.set('content-type', 'application/json');

    if (this.config.apiKey) {
      result.set('api-key', this.config.apiKey);
    }

    return result;
  }

  private url(path: string): string {
    return new URL(path, this.config.url).toString();
  }

  private shouldRetry(error: unknown): boolean {
    return error instanceof QdrantError
      && ['QDRANT_UNAVAILABLE', 'QDRANT_TIMEOUT'].includes(error.code);
  }

  private async delay(ms: number): Promise<void> {
    if (ms <= 0) {
      return;
    }

    await new Promise((resolve) => {
      setTimeout(resolve, ms);
    });
  }
}

function isAbortError(error: unknown): boolean {
  return error instanceof DOMException && error.name === 'AbortError';
}

function isMetadata(value: unknown): value is AiMemorySearchResult['metadata'] {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

type QdrantErrorCode = ConstructorParameters<typeof QdrantError>[0];
