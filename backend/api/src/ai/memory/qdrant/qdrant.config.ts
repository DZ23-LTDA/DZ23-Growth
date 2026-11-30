import type { AppEnv } from '../../../config/env.js';

export type QdrantDistance = 'Cosine' | 'Euclid' | 'Dot';

export type QdrantMemoryConfig = {
  url: string;
  apiKey?: string;
  collectionPrefix: string;
  vectorSize: number;
  distance: QdrantDistance;
  timeoutMs: number;
  retryAttempts: number;
  retryBackoffMs: number;
  enabled: boolean;
  defaultTopK: number;
  scoreThreshold: number;
};

export function createQdrantMemoryConfig(env: AppEnv): QdrantMemoryConfig {
  return {
    url: env.QDRANT_INTERNAL_URL || env.QDRANT_URL,
    ...(env.QDRANT_API_KEY ? { apiKey: env.QDRANT_API_KEY } : {}),
    collectionPrefix: env.QDRANT_COLLECTION_PREFIX,
    vectorSize: env.QDRANT_VECTOR_SIZE,
    distance: env.QDRANT_DISTANCE,
    timeoutMs: env.QDRANT_TIMEOUT_MS,
    retryAttempts: env.QDRANT_RETRY_ATTEMPTS,
    retryBackoffMs: env.QDRANT_RETRY_BACKOFF_MS,
    enabled: env.AI_MEMORY_ENABLED,
    defaultTopK: env.AI_MEMORY_DEFAULT_TOP_K,
    scoreThreshold: env.AI_MEMORY_SCORE_THRESHOLD,
  };
}
