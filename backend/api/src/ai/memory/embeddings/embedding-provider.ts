import type { AiMemoryVector } from '../documents/ai-memory.types.js';

export interface EmbeddingProvider {
  embedText(text: string): Promise<AiMemoryVector>;
  embedBatch(texts: string[]): Promise<AiMemoryVector[]>;
  /**
   * Quem produziu o vetor, para ficar gravado junto dele.
   *
   * A dimensão sozinha não protege: `text-embedding-3-small` e `ada-002` têm
   * os dois 1536, e trocar de um para o outro misturaria vetores de espaços
   * diferentes na mesma coleção. O Qdrant aceitaria calado, e a busca passaria
   * a comparar coisas incomparáveis.
   */
  readonly identificacao: EmbeddingProviderIdentity;
}

export type EmbeddingProviderIdentity = {
  readonly provider: string;
  readonly model: string;
  readonly dimensions: number;
};

export class FakeEmbeddingProvider implements EmbeddingProvider {
  constructor(private readonly vectorSize: number) {}

  get identificacao(): EmbeddingProviderIdentity {
    return { provider: 'fake', model: 'fake', dimensions: this.vectorSize };
  }

  async embedText(text: string): Promise<AiMemoryVector> {
    const seed = [...text].reduce((sum, char) => sum + char.charCodeAt(0), 0);

    return Array.from({ length: this.vectorSize }, (_, index) => ((seed + index) % 997) / 997);
  }

  async embedBatch(texts: string[]): Promise<AiMemoryVector[]> {
    return Promise.all(texts.map((text) => this.embedText(text)));
  }
}
