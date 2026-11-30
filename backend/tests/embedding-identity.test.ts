import { describe, expect, it } from 'vitest';

import { FakeEmbeddingProvider } from '../api/src/ai/memory/index.js';
import { OllamaEmbeddingProvider } from '../api/src/ai/memory/embeddings/ollama-embedding.provider.js';

/**
 * A dimensão do vetor não protege contra troca de modelo.
 *
 * `nomic-embed-text` e `mxbai-embed-large` cabem na mesma coleção depois do
 * ajuste de tamanho. Trocar de um para o outro coloca vetores de espaços diferentes na
 * mesma coleção: o Qdrant aceita calado, porque a dimensão bate, e a busca
 * passa a comparar coisas incomparáveis sem nenhum erro.
 *
 * Por isso a origem vai gravada junto do vetor.
 */
describe('identificação do provedor de embedding', () => {
  it('modelos diferentes com a MESMA dimensão são distinguíveis', () => {
    // Este é o cenário que a dimensão não pega.
    const a = new OllamaEmbeddingProvider({ baseUrl: 'http://ollama:11434', model: 'nomic-embed-text', vectorSize: 768 });
    const b = new OllamaEmbeddingProvider({ baseUrl: 'http://ollama:11434', model: 'mxbai-embed-large', vectorSize: 768 });
    expect(a.identificacao.dimensions).toBe(b.identificacao.dimensions);
    expect(a.identificacao.model).not.toBe(b.identificacao.model);
  });

  it('o provedor do Ollama diz o modelo e a dimensão configurados', () => {
    const provedor = new OllamaEmbeddingProvider({
      baseUrl: 'http://ollama:11434', model: 'nomic-embed-text', vectorSize: 768, timeoutMs: 1000,
    });
    expect(provedor.identificacao).toEqual({
      provider: 'ollama', model: 'nomic-embed-text', dimensions: 768,
    });
  });

  it('o provedor falso se declara falso', () => {
    // Se algum vetor gravado disser `provider: fake`, é identificável e
    // removível sem adivinhação.
    expect(new FakeEmbeddingProvider(1536).identificacao.provider).toBe('fake');
  });

  it('todo provedor se identifica — nenhum fica anônimo', () => {
    const provedores = [
      new FakeEmbeddingProvider(1536),
      new OllamaEmbeddingProvider({ baseUrl: 'http://x', model: 'm', vectorSize: 8, timeoutMs: 1 }),
    ];
    for (const p of provedores) {
      expect(p.identificacao.provider).toBeTruthy();
      expect(p.identificacao.model).toBeTruthy();
      expect(p.identificacao.dimensions).toBeGreaterThan(0);
    }
  });
});
