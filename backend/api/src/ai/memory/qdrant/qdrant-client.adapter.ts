import type {
  AiMemoryDocument,
  AiMemorySearchResult,
  AiMemoryVector,
} from '../documents/ai-memory.types.js';
import type { QdrantDistance } from './qdrant.config.js';

export type QdrantAdapterHealth = {
  status: 'connected' | 'disconnected';
  provider: 'qdrant';
  checkedAt: string;
  error?: string;
};

export type CreateCollectionInput = {
  collectionName: string;
  vectorSize: number;
  distance: QdrantDistance;
};

export type SearchInput = {
  collectionName: string;
  vector: AiMemoryVector;
  topK: number;
};

export interface QdrantClientAdapter {
  health(): Promise<QdrantAdapterHealth>;
  collectionExists(collectionName: string): Promise<boolean>;
  createCollection(input: CreateCollectionInput): Promise<void>;
  upsertDocument(collectionName: string, document: AiMemoryDocument): Promise<void>;
  deleteDocument(collectionName: string, documentId: string): Promise<void>;
  search(input: SearchInput): Promise<AiMemorySearchResult[]>;
  shutdown(): Promise<void>;
}

export class DisconnectedQdrantClientAdapter implements QdrantClientAdapter {
  async health(): Promise<QdrantAdapterHealth> {
    return {
      status: 'disconnected',
      provider: 'qdrant',
      checkedAt: new Date().toISOString(),
      error: 'Qdrant client is not connected.',
    };
  }

  async collectionExists(): Promise<boolean> {
    throw new Error('Qdrant client is not connected.');
  }

  async createCollection(): Promise<void> {
    throw new Error('Qdrant client is not connected.');
  }

  async upsertDocument(): Promise<void> {
    throw new Error('Qdrant client is not connected.');
  }

  async deleteDocument(): Promise<void> {
    throw new Error('Qdrant client is not connected.');
  }

  async search(): Promise<AiMemorySearchResult[]> {
    throw new Error('Qdrant client is not connected.');
  }

  async shutdown(): Promise<void> {
    return Promise.resolve();
  }
}
