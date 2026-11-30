import { describe, expect, it, vi } from 'vitest';

import { runInfraDiagnostics } from '../scripts/infra-diagnostics.js';

describe('Ollama runtime readiness', () => {
  it('does not take the DeepSeek model (SOFIA_LLM_MODEL) as the self-hosted Ollama model', async () => {
    const result = await runInfraDiagnostics({
      live: false,
      fetchImpl: vi.fn<typeof fetch>(),
      env: {
        OLLAMA_URL: 'http://ollama-dz23:11434',
        SOFIA_LLM_MODEL: 'deepseek-flash',
        OLLAMA_TIMEOUT_MS: '100',
      },
    });

    expect(result.ollama).toMatchObject({ configured: false, urlConfigured: true, modelConfigured: false });
    expect(result.ollama).not.toHaveProperty('model');
  });

  it('checks Ollama tags and configured model without leaking the tag payload', async () => {
    const fetchMock = vi.fn<typeof fetch>(async (url) => {
      if (String(url).endsWith('/api/tags')) {
        return new Response(JSON.stringify({
          models: [
            { name: 'qwen2.5:0.5b', digest: 'sensitive-digest-never-rendered' },
          ],
        }), { status: 200 });
      }

      return new Response(JSON.stringify({ message: { content: 'OK' } }), { status: 200 });
    });

    const result = await runInfraDiagnostics({
      live: true,
      fetchImpl: fetchMock,
      env: {
        OLLAMA_URL: 'http://ollama-dz23:11434',
        OLLAMA_MODEL: 'qwen2.5:0.5b',
        OLLAMA_TIMEOUT_MS: '100',
      },
    });

    expect(result.ollama).toMatchObject({
      configured: true,
      urlConfigured: true,
      modelConfigured: true,
      model: 'qwen2.5:0.5b',
      live: {
        ok: true,
        tagsOk: true,
        modelAvailable: true,
        generationOk: true,
      },
    });
    expect(fetchMock.mock.calls[0]?.[0]).toBe('http://ollama-dz23:11434/api/tags');
    expect(JSON.stringify(result)).not.toContain('sensitive-digest-never-rendered');
  });

  it('accepts OLLAMA_BASE_URL as an alias in diagnostics', async () => {
    const fetchMock = vi.fn<typeof fetch>(async (url) => {
      if (String(url).endsWith('/api/tags')) {
        return new Response(JSON.stringify({
          models: [{ name: 'qwen2.5:0.5b' }],
        }), { status: 200 });
      }

      return new Response(JSON.stringify({ message: { content: 'OK' } }), { status: 200 });
    });

    const result = await runInfraDiagnostics({
      live: true,
      fetchImpl: fetchMock,
      env: {
        OLLAMA_BASE_URL: 'http://ollama-dz23:11434/',
        OLLAMA_MODEL: 'qwen2.5:0.5b',
        OLLAMA_TIMEOUT_MS: '100',
      },
    });

    expect(result.ollama).toMatchObject({
      configured: true,
      urlConfigured: true,
      live: {
        ok: true,
        tagsOk: true,
        modelAvailable: true,
        generationOk: true,
      },
    });
    expect(fetchMock.mock.calls[0]?.[0]).toBe('http://ollama-dz23:11434/api/tags');
  });

  it('reports a missing Ollama model from tags without printing available models', async () => {
    const fetchMock = vi.fn<typeof fetch>(async () => new Response(JSON.stringify({
      models: [{ name: 'other-model', digest: 'hidden-digest' }],
    }), { status: 200 }));

    const result = await runInfraDiagnostics({
      live: true,
      fetchImpl: fetchMock,
      env: {
        OLLAMA_URL: 'http://ollama-dz23:11434',
        OLLAMA_MODEL: 'qwen2.5:0.5b',
      },
    });

    expect(result.ollama.live).toMatchObject({
      ok: false,
      tagsOk: true,
      modelAvailable: false,
      errorCode: 'OLLAMA_MODEL_NOT_FOUND',
    });
    expect(JSON.stringify(result)).not.toContain('other-model');
    expect(JSON.stringify(result)).not.toContain('hidden-digest');
  });
});
