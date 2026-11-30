import { describe, expect, it } from 'vitest';

import { createEmbeddingProvider } from '../api/src/ai/sofia/enterprise/sofia-enterprise.factory.js';
import { FakeEmbeddingProvider } from '../api/src/ai/memory/index.js';
import { ConfigService } from '../api/src/config/config.service.js';
import { validEnv } from './helpers/env.js';

import type { FastifyInstance } from 'fastify';

/**
 * O provedor falso gera vetor pela soma dos códigos dos caracteres. Dois textos
 * diferentes com a mesma soma produzem o MESMO vetor — a busca semântica
 * passaria a devolver qualquer coisa, sem erro nenhum que denunciasse.
 *
 * Ele existia sem guarda de ambiente em `plugins/internal-routes.ts`, e as
 * rotas internas de memória da Sofia rodavam assim em produção, gravando no
 * mesmo Qdrant que a Sofia lê com vetor de verdade.
 */
function app(overrides: NodeJS.ProcessEnv): FastifyInstance {
  const base = validEnv();
  for (const [chave, valor] of Object.entries(overrides)) {
    if (valor === undefined) delete base[chave];
    else base[chave] = valor;
  }
  return { config: ConfigService.fromEnv(base) } as unknown as FastifyInstance;
}

const SEM_PROVEDOR = {
  OLLAMA_URL: undefined, OLLAMA_EMBEDDING_MODEL: undefined,
};

describe('escolha do provedor de embedding', () => {
  it('em produção, sem provedor real, não devolve nada', () => {
    // `undefined` obriga quem chama a decidir. Devolver o falso seria fingir
    // que mediu.
    expect(createEmbeddingProvider(app({ ...SEM_PROVEDOR, NODE_ENV: 'production' }))).toBeUndefined();
  });

  it('em produção nunca devolve o provedor falso', () => {
    for (const cenario of [
      { ...SEM_PROVEDOR },
      { ...SEM_PROVEDOR, DEEPSEEK_API_KEY: 'sk-teste-1234567890' },
      { ...SEM_PROVEDOR, OLLAMA_URL: 'http://ollama:11434', OLLAMA_EMBEDDING_MODEL: 'nomic' },
    ]) {
      const provedor = createEmbeddingProvider(app({ ...cenario, NODE_ENV: 'production' }));
      expect(provedor).not.toBeInstanceOf(FakeEmbeddingProvider);
    }
  });

  it('fora de produção pode usar o falso, que é para isso', () => {
    const provedor = createEmbeddingProvider(app({ ...SEM_PROVEDOR, NODE_ENV: 'test' }));
    expect(provedor).toBeInstanceOf(FakeEmbeddingProvider);
  });

  it('usa os embeddings do Ollama quando configurados (F0-B5b: a OpenAI saiu)', () => {
    const provedor = createEmbeddingProvider(app({
      NODE_ENV: 'production',
      OLLAMA_URL: 'http://ollama:11434',
      OLLAMA_EMBEDDING_MODEL: 'nomic-embed-text',
    }));
    expect(provedor?.constructor.name).toBe('OllamaEmbeddingProvider');
  });

  it('em produção, a chave de um LLM não liga embeddings de outro provedor', () => {
    expect(createEmbeddingProvider(app({ ...SEM_PROVEDOR, NODE_ENV: 'production', DEEPSEEK_API_KEY: 'sk-teste-1234567890' }))).toBeUndefined();
  });

  it('o provedor falso realmente colide, que é por isso que não pode ir a produção', async () => {
    // Prova do risco, não suposição: 'ab' e 'ba' somam o mesmo.
    const falso = new FakeEmbeddingProvider(8);
    expect(await falso.embedText('ab')).toEqual(await falso.embedText('ba'));
  });
});

describe('rotas internas de memória', () => {
  it('não são registradas sem provedor de embedding', async () => {
    const { readFileSync } = await import('node:fs');
    const fonte = readFileSync(new URL('../api/src/plugins/internal-routes.ts', import.meta.url), 'utf8');
    // Só o código: o comentário que explica o defeito cita o nome antigo, e
    // um teste que olhasse o arquivo cru reprovaria a própria explicação.
    const codigo = fonte
      .split('\n')
      .filter((linha) => !linha.trimStart().startsWith('//'))
      .join('\n');

    // A construção do provedor tem de vir da fábrica, não de um `new` local.
    expect(codigo).toContain('createEmbeddingProvider(app)');
    expect(codigo).not.toContain('new FakeEmbeddingProvider');
    expect(codigo).toContain('if (embeddings) {');
  });
});
