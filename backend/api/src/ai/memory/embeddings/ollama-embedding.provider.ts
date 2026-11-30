import type { AiMemoryVector } from '../documents/ai-memory.types.js';
import type { EmbeddingProvider, EmbeddingProviderIdentity } from './embedding-provider.js';

export type OllamaEmbeddingProviderOptions = {
  baseUrl: string;
  model: string;
  vectorSize: number;
  timeoutMs?: number;
  fetch?: typeof fetch;
};

type OllamaEmbedResponse = {
  embeddings?: number[][];
  embedding?: number[];
};

export class OllamaEmbeddingProvider implements EmbeddingProvider {
  private readonly baseUrl: string;
  private readonly fetchImpl: typeof fetch;
  private readonly timeoutMs: number;

  constructor(private readonly options: OllamaEmbeddingProviderOptions) {
    this.baseUrl = options.baseUrl.replace(/\/+$/u, '');
    this.fetchImpl = options.fetch ?? fetch;
    this.timeoutMs = options.timeoutMs ?? 12000;
  }

  get identificacao(): EmbeddingProviderIdentity {
    return { provider: 'ollama', model: this.options.model, dimensions: this.options.vectorSize };
  }

  async embedText(text: string): Promise<AiMemoryVector> {
    const [embedding] = await this.embedBatch([text]);
    if (!embedding) {
      throw new OllamaEmbeddingProviderError('OLLAMA_EMBEDDING_EMPTY', 'Ollama embedding response was empty.');
    }

    return embedding;
  }

  async embedBatch(texts: string[]): Promise<AiMemoryVector[]> {
    if (texts.length === 0) {
      return [];
    }

    const payload = await this.request('/api/embed', {
      model: this.options.model,
      input: texts,
    }).catch(async (error) => {
      if (error instanceof OllamaEmbeddingProviderError && error.code === 'OLLAMA_EMBEDDING_REQUEST_FAILED') {
        return this.embedIndividually(texts);
      }
      throw error;
    });

    if (Array.isArray(payload)) {
      return payload;
    }

    const embeddings = payload.embeddings?.filter(isVector) ?? [];
    if (embeddings.length !== texts.length) {
      throw new OllamaEmbeddingProviderError(
        'OLLAMA_EMBEDDING_RESULT_MISMATCH',
        'Ollama embedding response did not match the input batch.',
      );
    }

    return embeddings.map((embedding) => resizeVector(embedding, this.options.vectorSize));
  }

  private async embedIndividually(texts: string[]): Promise<AiMemoryVector[]> {
    const embeddings: AiMemoryVector[] = [];
    for (const text of texts) {
      const payload = await this.request('/api/embeddings', {
        model: this.options.model,
        prompt: text,
      });
      if (!isVector(payload.embedding)) {
        throw new OllamaEmbeddingProviderError('OLLAMA_EMBEDDING_EMPTY', 'Ollama embedding response was empty.');
      }
      embeddings.push(resizeVector(payload.embedding, this.options.vectorSize));
    }
    return embeddings;
  }

  private async request(path: string, body: Record<string, unknown>): Promise<OllamaEmbedResponse> {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), this.timeoutMs);
    try {
      const response = await this.fetchImpl(`${this.baseUrl}${path}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
        signal: controller.signal,
      });

      if (!response.ok) {
        throw new OllamaEmbeddingProviderError('OLLAMA_EMBEDDING_REQUEST_FAILED', 'Ollama embedding request failed.');
      }

      return await response.json() as OllamaEmbedResponse;
    } catch (error) {
      if (error instanceof OllamaEmbeddingProviderError) {
        throw error;
      }
      throw new OllamaEmbeddingProviderError('OLLAMA_EMBEDDING_UNAVAILABLE', 'Ollama embedding service is unavailable.');
    } finally {
      clearTimeout(timeout);
    }
  }
}

export class OllamaEmbeddingProviderError extends Error {
  constructor(readonly code: string, message: string) {
    super(message);
    this.name = 'OllamaEmbeddingProviderError';
  }
}

function isVector(value: unknown): value is number[] {
  return Array.isArray(value) && value.every((item) => typeof item === 'number' && Number.isFinite(item));
}

function resizeVector(vector: number[], vectorSize: number): AiMemoryVector {
  if (vector.length === vectorSize) {
    return vector;
  }

  if (vector.length > vectorSize) {
    return vector.slice(0, vectorSize);
  }

  return [...vector, ...Array.from({ length: vectorSize - vector.length }, () => 0)];
}
