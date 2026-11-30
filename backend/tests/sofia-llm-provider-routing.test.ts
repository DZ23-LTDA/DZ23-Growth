import { describe, expect, it, vi } from 'vitest';

import {
  createSofiaEnterpriseService,
  FallbackSofiaLlmProvider,
  OllamaSofiaLlmProvider,
  OpenAiCompatibleSofiaLlmProvider,
  SofiaLlmProviderError,
} from '../api/src/ai/sofia/index.js';
import { ConfigService } from '../api/src/config/config.service.js';
import { validEnv } from './helpers/env.js';

function appWithEnv(overrides: NodeJS.ProcessEnv) {
  return {
    config: ConfigService.fromEnv(validEnv(overrides)),
    aiMemory: {},
    aiMemoryAudit: {},
    sofiaOrchestrator: {},
    storage: {},
    hasDecorator: () => false,
  };
}

describe('Sofia LLM provider routing', () => {
  it('builds Ollama Cloud first with local Ollama as fallback', () => {
    const service = createSofiaEnterpriseService(appWithEnv({
      NODE_ENV: 'production',
      SOFIA_LLM_PROVIDER: 'ollama',
      OLLAMA_CLOUD_URL: 'https://ollama.com',
      OLLAMA_CLOUD_MODEL: 'qwen3.5:397b',
      OLLAMA_API_KEY: 'placeholder-ollama-cloud-key',
      OLLAMA_URL: 'http://ollama-dz23:11434',
      OLLAMA_MODEL: 'qwen2.5:0.5b',
    }) as never);

    const llm = (service as unknown as { llm: FallbackSofiaLlmProvider }).llm;
    expect(llm).toBeInstanceOf(FallbackSofiaLlmProvider);
    const providers = (llm as unknown as { options: { providers: OllamaSofiaLlmProvider[] } }).options.providers;
    expect(providers).toHaveLength(2);
    expect((providers[0] as unknown as { baseUrl: string; model: string }).baseUrl).toBe('https://ollama.com');
    expect((providers[0] as unknown as { baseUrl: string; model: string }).model).toBe('qwen3.5:397b');
    expect((providers[1] as unknown as { baseUrl: string; model: string }).baseUrl).toBe('http://ollama-dz23:11434');
  });

  it('uses DeepSeek first and Ollama as the alternative in auto mode (D22)', () => {
    const service = createSofiaEnterpriseService(appWithEnv({
      NODE_ENV: 'production',
      OLLAMA_URL: 'http://ollama-dz23:11434',
      DEEPSEEK_API_KEY: 'placeholder-deepseek-key',
      SOFIA_LLM_PROVIDER: 'auto',
    }) as never);

    expect(service).toBeDefined();
    const llm = (service as unknown as { llm: FallbackSofiaLlmProvider }).llm;

    expect(llm).toBeInstanceOf(FallbackSofiaLlmProvider);
    const providers = (llm as unknown as { options: { providers: unknown[] } }).options.providers;
    expect(providers[0]).toBeInstanceOf(OpenAiCompatibleSofiaLlmProvider);
    expect((providers[0] as { baseUrl: string }).baseUrl).toBe('https://api.deepseek.com/v1');
    expect(providers[1]).toBeInstanceOf(OllamaSofiaLlmProvider);
  });

  it('does not let SOFIA_LLM_MODEL (the DeepSeek model) select the Ollama model when OLLAMA_MODEL is not set', () => {
    const service = createSofiaEnterpriseService(appWithEnv({
      NODE_ENV: 'production',
      OLLAMA_URL: 'http://ollama-dz23:11434',
      OLLAMA_MODEL: '',
      SOFIA_LLM_PROVIDER: 'ollama',
      SOFIA_LLM_MODEL: 'llama3.2:3b',
    }) as never);

    // F0-B6: o Ollama próprio usa só o OLLAMA_MODEL; sem ele, não há Ollama configurado.
    // F0-B7: sem optional chaining (passava sem conferir nada). Em produção, sem modelo do Ollama
    // não há provedor de LLM, e a fábrica não cria a Sofia (em vez de usar o modelo do DeepSeek).
    expect(service).toBeUndefined();
  });

  it('accepts OLLAMA_BASE_URL as a runtime alias for OLLAMA_URL', () => {
    const service = createSofiaEnterpriseService(appWithEnv({
      NODE_ENV: 'production',
      OLLAMA_URL: '',
      OLLAMA_BASE_URL: 'http://ollama-dz23:11434',
      OLLAMA_MODEL: 'qwen2.5:0.5b',
      SOFIA_LLM_PROVIDER: 'ollama',
    }) as never);

    expect(service).toBeDefined();
    const llm = (service as unknown as { llm: OllamaSofiaLlmProvider }).llm;

    expect(llm).toBeInstanceOf(OllamaSofiaLlmProvider);
    expect((llm as unknown as { baseUrl: string }).baseUrl).toBe('http://ollama-dz23:11434');
  });

  it('runs on DeepSeek alone in production', () => {
    const service = createSofiaEnterpriseService(appWithEnv({
      NODE_ENV: 'production',
      OLLAMA_URL: '',
      DEEPSEEK_API_KEY: 'placeholder-deepseek-key',
      SOFIA_LLM_PROVIDER: 'auto',
    }) as never);

    expect(service).toBeDefined();
  });

  it('fails closed in production auto mode when no usable LLM provider is configured', () => {
    const service = createSofiaEnterpriseService(appWithEnv({
      NODE_ENV: 'production',
      OLLAMA_URL: '',
      OLLAMA_MODEL: '',
      SOFIA_LLM_MODEL: '',
      DEEPSEEK_API_KEY: '',
      SOFIA_LLM_PROVIDER: 'auto',
    }) as never);

    expect(service).toBeUndefined();
  });

  it('fails closed in production when a selected provider has no key', () => {
    const service = createSofiaEnterpriseService(appWithEnv({
      NODE_ENV: 'production',
      DEEPSEEK_API_KEY: '',
      SOFIA_LLM_PROVIDER: 'deepseek',
    }) as never);

    expect(service).toBeUndefined();
  });

  it('fails closed in production when explicit Ollama has no configured model', () => {
    const service = createSofiaEnterpriseService(appWithEnv({
      NODE_ENV: 'production',
      OLLAMA_URL: 'http://ollama-dz23:11434',
      OLLAMA_MODEL: '',
      SOFIA_LLM_MODEL: '',
      SOFIA_LLM_PROVIDER: 'ollama',
    }) as never);

    expect(service).toBeUndefined();
  });

  it('allows auto mode to fallback from one provider to the next', async () => {
    const provider = new FallbackSofiaLlmProvider({
      providers: [
        {
          generate: async () => {
            throw new SofiaLlmProviderError('SOFIA_LLM_REQUEST_FAILED', 'Sofia LLM request failed.');
          },
        },
        {
          generate: async () => ({
            provider: 'ollama_cloud',
            model: 'qwen3.5:397b',
            text: 'Resposta premium controlada.',
          }),
        },
      ],
    });

    await expect(provider.generate({ messages: [{ role: 'user', content: 'Oi' }] }))
      .resolves.toMatchObject({
        provider: 'ollama_cloud',
        text: 'Resposta premium controlada.',
      });
  });

  it('sends OpenAI-compatible requests and keeps provider errors sanitized', async () => {
    const fetchMock = vi.fn<typeof fetch>(async () => new Response(JSON.stringify({
      choices: [{ message: { content: 'Resposta segura da Sofia.' } }],
      usage: { prompt_tokens: 21, completion_tokens: 8, total_tokens: 29, cost: 0.0000145 },
    }), { status: 200 }));
    const provider = new OpenAiCompatibleSofiaLlmProvider({
      apiKey: 'placeholder-provider-key',
      provider: 'deepseek',
      baseUrl: 'https://api.deepseek.com/v1',
      model: 'deepseek-flash',
      fetch: fetchMock,
    });

    await expect(provider.generate({
      messages: [{ role: 'user', content: 'Oi' }],
    })).resolves.toMatchObject({
      provider: 'deepseek',
      text: 'Resposta segura da Sofia.',
      usage: { inputTokens: 21, outputTokens: 8, totalTokens: 29, reportedCostUsdMicros: 15 },
    });

    expect(fetchMock.mock.calls[0]?.[0]).toBe('https://api.deepseek.com/v1/chat/completions');

    const failing = new OpenAiCompatibleSofiaLlmProvider({
      apiKey: 'placeholder-provider-key',
      provider: 'deepseek',
      fetch: vi.fn<typeof fetch>(async () => new Response('upstream secret-ish body', { status: 500 })),
    });
    await expect(failing.generate({ messages: [{ role: 'user', content: 'Oi' }] }))
      .rejects.toThrow('Sofia LLM request failed.');
  });

  it('sends Ollama chat requests and keeps upstream errors sanitized', async () => {
    const fetchMock = vi.fn<typeof fetch>(async () => new Response(JSON.stringify({
      message: { content: 'Resposta local da Sofia.' },
      prompt_eval_count: 14,
      eval_count: 6,
    }), { status: 200 }));
    const provider = new OllamaSofiaLlmProvider({
      baseUrl: 'http://ollama-dz23:11434/',
      model: 'qwen2.5:0.5b',
      fetch: fetchMock,
    });

    await expect(provider.generate({
      messages: [{ role: 'user', content: 'Oi' }],
      maxTokens: 120,
    })).resolves.toMatchObject({
      provider: 'ollama',
      model: 'qwen2.5:0.5b',
      text: 'Resposta local da Sofia.',
      usage: { inputTokens: 14, outputTokens: 6, totalTokens: 20 },
    });

    expect(fetchMock.mock.calls[0]?.[0]).toBe('http://ollama-dz23:11434/api/chat');
    expect(fetchMock.mock.calls[0]?.[1]?.body).toEqual(expect.stringContaining('"stream":false'));

    const failing = new OllamaSofiaLlmProvider({
      baseUrl: 'http://ollama-dz23:11434',
      model: 'qwen2.5:0.5b',
      fetch: vi.fn<typeof fetch>(async () => new Response('internal provider details', { status: 500 })),
    });

    await expect(failing.generate({ messages: [{ role: 'user', content: 'Oi' }] }))
      .rejects.toThrow('Sofia LLM request failed.');
  });

  it('authenticates Ollama Cloud without sending the key in the request body', async () => {
    const fetchMock = vi.fn<typeof fetch>(async () => new Response(JSON.stringify({
      message: { content: 'Resposta da nuvem Ollama.' },
    }), { status: 200 }));
    const provider = new OllamaSofiaLlmProvider({
      baseUrl: 'https://ollama.com',
      model: 'qwen3.5:397b',
      apiKey: 'placeholder-ollama-cloud-key',
      fetch: fetchMock,
    });

    await provider.generate({ messages: [{ role: 'user', content: 'Oi' }] });

    expect(new Headers(fetchMock.mock.calls[0]?.[1]?.headers).get('authorization'))
      .toBe('Bearer placeholder-ollama-cloud-key');
    expect(fetchMock.mock.calls[0]?.[1]?.body).not.toEqual(expect.stringContaining('placeholder-ollama-cloud-key'));
  });

  it('times out OpenAI-compatible requests with a sanitized provider error', async () => {
    const provider = new OpenAiCompatibleSofiaLlmProvider({
      apiKey: 'placeholder-provider-key',
      provider: 'deepseek',
      fetch: neverResolvingFetch(),
      timeoutMs: 1,
    });

    await expect(provider.generate({ messages: [{ role: 'user', content: 'Oi' }] }))
      .rejects.toMatchObject({
        code: 'SOFIA_LLM_REQUEST_TIMEOUT',
        message: 'Sofia LLM request timed out.',
      });
  });

  it('falls back to the next provider when an upstream LLM times out', async () => {
    const provider = new FallbackSofiaLlmProvider({
      providers: [
        new OpenAiCompatibleSofiaLlmProvider({
          apiKey: 'placeholder-provider-key',
          provider: 'deepseek',
          fetch: neverResolvingFetch(),
          timeoutMs: 1,
        }),
        {
          generate: async () => ({
            provider: 'ollama',
            model: 'qwen2.5:0.5b',
            text: 'Resposta local depois do timeout.',
          }),
        },
      ],
    });

    await expect(provider.generate({ messages: [{ role: 'user', content: 'Oi' }] }))
      .resolves.toMatchObject({
        provider: 'ollama',
        text: 'Resposta local depois do timeout.',
      });
  });
});

function neverResolvingFetch(): typeof fetch {
  return vi.fn<typeof fetch>((_input, init) => new Promise<Response>((_resolve, reject) => {
    init?.signal?.addEventListener('abort', () => {
      const error = new Error('aborted upstream request');
      error.name = 'AbortError';
      reject(error);
    });
  }));
}
