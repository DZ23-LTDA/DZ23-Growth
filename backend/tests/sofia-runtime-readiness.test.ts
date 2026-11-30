import { describe, expect, it, vi } from 'vitest';

import { ConfigService } from '../api/src/config/config.service.js';
import { resolveSofiaRuntimeReadiness } from '../api/src/observability/index.js';
import { validEnv } from './helpers/env.js';

describe('Sofia runtime readiness', () => {
  it('reports a healthy Ollama + RAG runtime without leaking credentials', async () => {
    const config = ConfigService.fromEnv(validEnv({
      OLLAMA_URL: 'http://ollama-dz23:11434',
      OLLAMA_MODEL: 'qwen2.5:0.5b',
      OLLAMA_EMBEDDING_MODEL: 'nomic-embed-text',
      DEEPSEEK_API_KEY: 'secret-deepseek-key',
    }));
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({ ok: true }), { status: 200 }));

    const result = await resolveSofiaRuntimeReadiness(config, fetchMock);

    expect(result.brain).toMatchObject({
      name: 'Cerebrosofia',
      architecture: 'native',
      llm: { configured: true, healthy: true, verified: true },
      rag: { configured: true, healthy: true },
    });
    expect(result.capabilities).toEqual([
      expect.objectContaining({ id: 'llm', providers: ['deepseek', 'ollama'], status: 'operational' }),
      expect.objectContaining({ id: 'rag', providers: ['qdrant', 'ollama-embeddings'], status: 'operational' }),
    ]);
    expect(JSON.stringify(result)).not.toContain('secret-');
  });

  it('reports DeepSeek alone as configured but not verified (D22)', async () => {
    const config = ConfigService.fromEnv(validEnv({ OLLAMA_URL: '', DEEPSEEK_API_KEY: 'secret-deepseek-key' }));

    const result = await resolveSofiaRuntimeReadiness(config, vi.fn(async () => new Response('{}', { status: 200 })));

    // Sem sonda do DeepSeek, o painel não afirma saúde: configurado, não verificado.
    expect(result.capabilities.find((item) => item.id === 'llm')).toEqual({ id: 'llm', providers: ['deepseek'], status: 'configured' });
    expect(result.brain.llm).toMatchObject({ configured: true, healthy: null, latencyMs: null, verified: false });
    expect(JSON.stringify(result)).not.toContain('secret-');
  });

  it('does not borrow the self-hosted Ollama probe latency for a remote LLM', async () => {
    const config = ConfigService.fromEnv(validEnv({
      OLLAMA_URL: 'http://ollama-dz23:11434',
      OLLAMA_MODEL: 'qwen2.5:0.5b',
      DEEPSEEK_API_KEY: 'secret-deepseek-key',
    }));

    const result = await resolveSofiaRuntimeReadiness(config, vi.fn(async () => { throw new Error('offline'); }));

    // O Ollama próprio caiu e o DeepSeek não tem sonda: nada foi verificado como saudável.
    expect(result.brain.llm).toMatchObject({ configured: true, healthy: null, latencyMs: null, verified: false });
    expect(result.brain.llm.providers).toEqual([
      { id: 'deepseek', configured: true, healthy: null, latencyMs: null, verified: false },
      expect.objectContaining({ id: 'ollama', configured: true, healthy: false, verified: true }),
    ]);
    expect(result.capabilities.find((item) => item.id === 'llm')?.status).toBe('configured');
  });

  it('reports Ollama Cloud as configured but not verified', async () => {
    const config = ConfigService.fromEnv(validEnv({
      OLLAMA_URL: '',
      DEEPSEEK_API_KEY: '',
      OLLAMA_CLOUD_URL: 'https://ollama.com',
      OLLAMA_CLOUD_MODEL: 'qwen3.5:397b',
      OLLAMA_API_KEY: 'secret-ollama-key',
    }));

    const result = await resolveSofiaRuntimeReadiness(config, vi.fn(async () => new Response('{}', { status: 200 })));

    // Ollama Cloud é reportado separado do Ollama próprio e, sem sonda, não é dado como saudável.
    expect(result.capabilities.find((item) => item.id === 'llm')).toEqual({ id: 'llm', providers: ['ollama_cloud'], status: 'configured' });
    expect(result.brain.llm.providers).toEqual([
      { id: 'ollama_cloud', configured: true, healthy: null, latencyMs: null, verified: false },
    ]);
    expect(JSON.stringify(result)).not.toContain('secret-');
  });

  it('reports Ollama Cloud and the self-hosted Ollama as separate providers', async () => {
    const config = ConfigService.fromEnv(validEnv({
      OLLAMA_URL: 'http://ollama-dz23:11434',
      OLLAMA_MODEL: 'qwen2.5:0.5b',
      DEEPSEEK_API_KEY: '',
      OLLAMA_CLOUD_URL: 'https://ollama.com',
      OLLAMA_CLOUD_MODEL: 'qwen3.5:397b',
      OLLAMA_API_KEY: 'secret-ollama-key',
    }));

    const result = await resolveSofiaRuntimeReadiness(config, vi.fn(async () => new Response('{}', { status: 200 })));

    expect(result.capabilities.find((item) => item.id === 'llm')).toEqual({ id: 'llm', providers: ['ollama_cloud', 'ollama'], status: 'operational' });
    expect(result.brain.llm.providers.map((provider) => provider.id)).toEqual(['ollama_cloud', 'ollama']);
    expect(result.brain.llm).toMatchObject({ configured: true, healthy: true, verified: true });
    expect(JSON.stringify(result)).not.toContain('secret-');
  });

  it('fails closed when the only LLM is a self-hosted Ollama that is unreachable', async () => {
    const config = ConfigService.fromEnv(validEnv({
      OLLAMA_URL: 'http://ollama-dz23:11434',
      OLLAMA_MODEL: 'qwen2.5:0.5b',
      DEEPSEEK_API_KEY: '',
    }));

    const result = await resolveSofiaRuntimeReadiness(config, vi.fn(async () => { throw new Error('offline'); }));

    expect(result.capabilities.find((item) => item.id === 'llm')).toMatchObject({ providers: ['ollama'], status: 'configured' });
    expect(result.brain.llm).toMatchObject({ configured: true, healthy: false });
  });

  it('has no voice, vision, document or realtime capability in the v1', async () => {
    const result = await resolveSofiaRuntimeReadiness(ConfigService.fromEnv(validEnv()), vi.fn(async () => new Response('{}')));
    expect(result.capabilities.map((item) => item.id)).toEqual(['llm', 'rag']);
    expect(result).not.toHaveProperty('localSpeech');
    expect(result).not.toHaveProperty('voiceReplyMode');
  });
});

describe('Sofia memory vector sizing', () => {
  const env = {
    OLLAMA_URL: 'http://ollama-dz23:11434',
    OLLAMA_MODEL: 'qwen2.5:0.5b',
    OLLAMA_EMBEDDING_MODEL: 'nomic-embed-text',
    QDRANT_URL: 'http://qdrant-dz23:6333',
  };

  function fetchWith(embeddingLength: number | undefined) {
    return vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith('/api/show')) {
        const body = embeddingLength === undefined
          ? {}
          : { model_info: { 'nomic-bert.embedding_length': embeddingLength } };
        return new Response(JSON.stringify(body), { status: 200 });
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    });
  }

  it('stays healthy when a smaller model is padded up to the collection size', async () => {
    // Appending zeros leaves cosine similarity between padded vectors unchanged,
    // so this costs storage, not meaning.
    const config = ConfigService.fromEnv(validEnv({ ...env, QDRANT_VECTOR_SIZE: '1536' }));

    const result = await resolveSofiaRuntimeReadiness(config, fetchWith(768));

    expect(result.brain.rag.healthy).toBe(true);
    expect(result.brain.rag.vectorTruncation).toBeUndefined();
  });

  it('reports a fault when the model is larger and every vector gets truncated', async () => {
    const config = ConfigService.fromEnv(validEnv({ ...env, QDRANT_VECTOR_SIZE: '768' }));

    const result = await resolveSofiaRuntimeReadiness(config, fetchWith(1536));

    expect(result.brain.rag.healthy).toBe(false);
    expect(result.brain.rag.vectorTruncation).toEqual({ configured: 768, model: 1536 });
    expect(result.capabilities.find((capability) => capability.id === 'rag')?.status).not.toBe('operational');
  });

  it('stays healthy when the model matches exactly', async () => {
    const config = ConfigService.fromEnv(validEnv({ ...env, QDRANT_VECTOR_SIZE: '768' }));

    const result = await resolveSofiaRuntimeReadiness(config, fetchWith(768));

    expect(result.brain.rag.healthy).toBe(true);
    expect(result.brain.rag.vectorTruncation).toBeUndefined();
  });

  it('does not invent a fault when the dimension cannot be read', async () => {
    const config = ConfigService.fromEnv(validEnv({ ...env, QDRANT_VECTOR_SIZE: '768' }));

    const result = await resolveSofiaRuntimeReadiness(config, fetchWith(undefined));

    expect(result.brain.rag.vectorTruncation).toBeUndefined();
    expect(result.brain.rag.healthy).toBe(true);
  });
});
