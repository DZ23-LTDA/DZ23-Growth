import type {
  AiMemoryDocument,
  AiMemorySearchResult,
  AiMemoryVector,
} from '../documents/ai-memory.types.js';
import type { AiMemoryOwner } from '../documents/memory-owner.js';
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
  /** SEG-13: dono exigido; o filtro vai na consulta do índice, antes do limite de resultados. */
  owner: AiMemoryOwner;
};

/** SEG-13: o que apagar de uma coleção. `companyId` ausente = o inquilino inteiro (a coleção é só dele). */
export type AiMemoryDeleteFilter = { tenantId: string; companyId?: string; documentId?: string; metadata?: Record<string, string> };

export interface QdrantClientAdapter {
  health(): Promise<QdrantAdapterHealth>;
  collectionExists(collectionName: string): Promise<boolean>;
  createCollection(input: CreateCollectionInput): Promise<void>;
  upsertDocument(collectionName: string, document: AiMemoryDocument): Promise<void>;
  deleteDocument(collectionName: string, documentId: string): Promise<void>;
  /** Vários de uma vez; sem ele, o serviço apaga um a um. */
  deleteDocuments?(collectionName: string, documentIds: readonly string[]): Promise<void>;
  /** Apaga o que casa com o filtro (tudo junto) e devolve quantos eram. Sem ele, o serviço recusa. */
  deleteWhere?(collectionName: string, filter: AiMemoryDeleteFilter): Promise<number>;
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
